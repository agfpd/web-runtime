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

import {realpathSync,mkdirSync} from 'node:fs'
import {bindSource,nativeParser,claudeRichEvents,codexRichEvents} from '../src/activity.ts'
import {ToolDetails} from '../src/toolDetails.ts'
import {historicalNames} from '../src/primary.ts'

test('MCP: committed legacy names, persisted names and SSE agree; no payload in titles',async()=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'titles-')))
  try{
    const env={HOME:home,IAPEER_ROOT:home},dir=join(home,'.codex/sessions')
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(home,'peers-profiles.json'),JSON.stringify({peers:[{personality:'p',cwd:home}]}))
    const file=join(dir,'rollout-session.jsonl'),details=new ToolDetails(env)
    const rows=['search','fetch','fetch','fetch'].map((tool,i)=>completed('exec-'+i,
      {type:'McpToolCall',server:'docs',tool,status:'completed',arguments:{query:'HIDDEN'},result:{text:'HIDDEN'}}))
    const raw=[{type:'session_meta',payload:{id:'session',cwd:home}},start[1]!,...rows]
    writeFileSync(file,lines(raw))
    const parse=nativeParser('codex')!
    const events=raw.flatMap(o=>bindSource(file,'codex',o,parse(o)))
    const saved=replay(rows)
    const turn:any={id:'p:1',peer:'p',runtime:'codex',steps:events.map((e:any)=>({tool:e.tool,sourceHash:e.sourceHash}))}
    const load=()=>historicalNames(env,'p',[turn],new AbortController().signal)
    const before=details.history(turn),after=details.history(turn,await load())
    for(const [i,ev] of events.entries()){
      const pair={mcpServer:'docs',mcpTool:i?'fetch':'search'}
      const live=details.event({...ev,peer:'p',turnId:'p:1',seq:i,ts:'now'} as any)
      for(const s of [saved[i],live,after.steps[i]])expect(s).toMatchObject(pair)
      expect(after.steps[i]).toMatchObject(before.steps[i]!)
      expect(JSON.stringify([live,after])).not.toMatch(/sourceHash|HIDDEN|arguments|resultHash/)
    }
    writeFileSync(file,lines(raw).replaceAll('HIDDEN','CHANGED'))
    expect(details.history(turn,await load())).toEqual(before)
  }finally{rmSync(home,{recursive:true,force:true})}
})

test('MCP: independent safe identifiers only, no inference or IAP rename',()=>{
  const d=new ToolDetails({})
  const direct=(name:string,namespace?:string)=>d.event({...codexRichEvents(response({
    type:'function_call',call_id:'c',name,namespace,arguments:'{"query":"HIDDEN"}'}))[0],peer:'p',turnId:'p:1',seq:1} as any)
  expect(direct('t'.repeat(256),'mcp__'+'s'.repeat(256))).toMatchObject({mcpServer:'s'.repeat(256),mcpTool:'t'.repeat(256)})
  expect(direct('fetch','mcp__bad/server')).toMatchObject({mcpTool:'fetch'})
  for(const name of ['bad/path','sk-'+'a'.repeat(20),'secret-'+'a'.repeat(18),'x'.repeat(257)]){
    const row=direct(name,'mcp__demo')
    expect(row).toMatchObject({tool:'Tool',mcpServer:'demo'})
    expect(JSON.stringify(row)).not.toContain(name)
  }
  for(const row of [direct('send_to_peer','mcp__iapeer'),direct('exec'),direct('mcp__a__b__c')]){
    expect(JSON.stringify(row)).not.toMatch(/mcpServer|mcpTool|HIDDEN/)
  }
  expect(claudeRichEvents({type:'assistant',message:{content:[{type:'tool_use',id:'x',name:'mcp__docs__find'}]}})[0])
    .toMatchObject({tool:'find',mcpServer:'docs',mcpTool:'find'})
})
