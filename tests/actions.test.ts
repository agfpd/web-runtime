import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ActivityEngine, createRichReader, backfillCurrentTurn } from '../src/activity.ts'
import { TurnStore } from '../src/history.ts'

const start = [
  { type: 'session_meta', payload: { id: 'session' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
]
const ack = { ok: true, delivered_to: { personality: 'recipient', runtime: 'telegram' } }
const send = { type: 'McpToolCall', server: 'iapeer', tool: 'send_to_peer', status: 'completed',
  arguments: { personality: 'recipient', message: '<img onerror=oops>', attachments: ['/unused'] },
  result: { structuredContent: ack } }
const completed = (id: string, item: object, fields = {}) => ({
  timestamp: '2026-12-16T10:49:30.303Z', type: 'event_msg',
  payload: { type: 'item_completed', item: { id, ...item }, thread_id: 'session', turn_id: 'turn', ...fields },
})
const response = (payload: object) => ({ type: 'response_item', payload })
const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'

function replay(rows: object[]) {
  const dir = mkdtempSync(join(tmpdir(), 'actions-'))
  try {
    const file = join(dir, 'rollout.jsonl')
    writeFileSync(file, lines(start))
    const reader = createRichReader(file, 'codex')!
    const events = rows.flatMap(row => { appendFileSync(file, lines([row])); return reader.poll() })
    expect(backfillCurrentTurn(file, 'codex')).toEqual(events)
    const watcher = { turnSteps: [], steps: 0, turnByCall: new Map() }
    for (const e of events) (ActivityEngine.prototype as any).absorbStep(watcher, e)
    const db = join(dir, 'turns')
    new TurnStore(db).append({id:'p:1', peer:'p', runtime:'codex', startedAt:1, endedAt:2,
      durationMs:1, afterId:0, steps:watcher.turnSteps, tokens:null})
    const store = new TurnStore(db)
    store.load()
    return store.query()[0]!.steps
  } finally { rmSync(dir, {recursive:true,force:true}) }
}

test('nested batch: order, identity, errors, dedup, no inference from code or stdout', () => {
  const steps = replay([
    response({type:'custom_tool_call', name:'exec', call_id:'wrapper', input:"eval(load('send'))()"}),
    completed('x', send, {turn_id:'foreign'}), completed('x', send, {thread_id:'other'}),
    completed('x', {...send, server:'lookalike'}), completed('x', send, {type:'item_started'}),
    completed('a', send), completed('a', send),
    completed('exec-c', {type:'CommandExecution',command:['sh','-c','git status; npm view SECRET'],status:'failed', exit_code:1}),
    completed('b', {...send,status:'failed',result:{isError:true, content:[{text:'not confirmed'}]}}),
    response({type:'custom_tool_call_output',call_id:'wrapper',output:JSON.stringify(ack)}),
  ])
  expect(steps).toMatchObject([
    {tool:'exec', output:JSON.stringify(ack)},
    {tool:'IAP', outbound:true, at:Date.parse('2026-12-16T10:49:30.303Z'), label:'recipient · telegram', outcome:'accepted', input:send.arguments.message},
    {tool:'Shell',label:'In command: git status · npm view',isError:true,output:'Exit 1'},
    {tool:'IAP',outcome:'failed',isError:true,output:'not confirmed'},
  ])
  expect(JSON.stringify(steps)).not.toMatch(/SECRET|unused/)
})

test('shell headers ignore quoted mentions, arguments, comments and assignments', () => {
  const cmd = 'X="secret; git push" Y=1 git status; echo "ok; git commit"; npm view package # git add; git push'
  expect(replay([completed('exec-c',{type:'CommandExecution',command:['sh','-c',cmd],status:'completed',exit_code:0})]))
    .toMatchObject([{label:'In command: git status · npm view'}])
})

test('pending is not confirmed, absent or inconsistent proof never goes green', () => {
  const cases = [{...ack,queued:true},{...ack,queued:true,acceptance:'pending'},{...ack,unconfirmed:true},
    {ok:true},{...ack,delivered_to:{personality:'wrong',runtime:'telegram'}},{ok:false}]
  const steps = replay(cases.map((structuredContent,n)=>completed(String(n),{...send,result:{structuredContent}})))
  expect(steps.map(s=>'outcome' in s && s.outcome)).toEqual(['queued','pending','pending','unknown','unknown','failed'])
})

test('direct request and native confirmation produce one card; CUA title and failed result survive', () => {
  expect(replay([
    response({type:'function_call',name:'send_to_peer',namespace:'mcp__iapeer',call_id:'a',arguments:JSON.stringify(send.arguments)}),
    completed('a',send),response({type:'function_call_output',call_id:'a',output:'ignored'}),
    response({type:'function_call',name:'js',namespace:'mcp__cua_repl',call_id:'c',arguments:JSON.stringify({title:'Inspect mobile layout',code:'... '})}),
    completed('c',{type:'McpToolCall',server:'cua_repl',tool:'js',status:'failed'}),
    response({type:'function_call_output',call_id:'c',output:'error'}),
  ])).toMatchObject([{tool:'IAP',outcome:'accepted'}, {tool:'Computer Use',label:'Inspect mobile layout',isError:true,output:'error'}])
})
