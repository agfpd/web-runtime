import {test,expect} from 'bun:test'
import {appendFileSync,mkdirSync,mkdtempSync,realpathSync,rmSync,utimesSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {
  ActivityEngine,backfillCurrentTurn,bindSource,codexTranscriptPath,createRichReader,
  inboundForCurrentTurn,nativeParser,recentSessionStarts,type ActivityEvent
} from '../src/activity.ts'
import {TurnStore,HistoryStore} from '../src/history.ts'
import {previewService} from '../src/previews.ts'
import {codexSample} from '../src/runtimeLimits.ts'
import {primary} from '../src/primary.ts'

const parent=crypto.randomUUID(),child=crypto.randomUUID(),sibling=crypto.randomUUID()
const turn=crypto.randomUUID(),other=crypto.randomUUID()
const stamp=(at=Date.now())=>new Date(at).toISOString()
const event=(type:string,fields:object={})=>({type:'event_msg',timestamp:stamp(),payload:{type,...fields}})
const start=(id=turn)=>event('task_started',{turn_id:id,root_turn_id:id})
const end=(id=turn)=>event('task_complete',{turn_id:id,root_turn_id:id})
const tokens=(n:number,fields:object={})=>event('token_count',{info:{last_token_usage:{input_tokens:n}},...fields})
const item=(item:object,thread_id=parent,turn_id=turn)=>event('item_completed',{thread_id,turn_id,item})
const call=(name:string,call_id=name,extra:object={})=>({type:'response_item',timestamp:stamp(),
  payload:{type:'function_call',call_id,name,arguments:'{}',...extra}})
const message=(text:string)=>({type:'UserMessage',content:[{type:'text',text:
  '<iap from="origin" runtime="codex" ts="00:00:00">\n<msg>'+text+'</msg>\n</iap>'}]})
const worker={source:{subagent:{thread_spawn:{parent_thread_id:parent,depth:1}}},thread_source:'subagent',parent_thread_id:parent,session_id:parent}
const lines=(...rows:object[])=>rows.map(x=>JSON.stringify(x)+'\n').join('')
const append=(file:string,...rows:object[])=>appendFileSync(file,lines(...rows))
async function lab(fn:(s:ReturnType<typeof create>)=>unknown){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'web-codex-')))
  const s=create(home)
  try{await fn(s)}finally{s.e.stop();rmSync(home,{recursive:true,force:true})}
}
function create(home:string){
  const peer='demo',env={HOME:home,IAPEER_ROOT:home,WEB_RUNTIME_IAPEER_BIN:home+'/no-bin'}
  const dir=join(home,'.codex/sessions/2026/12/26')
  mkdirSync(dir,{recursive:true})
  const profile={personality:peer,cwd:home,intelligence:'artificial',default_runtime:'codex'}
  writeFileSync(join(home,'peers-profiles.json'),JSON.stringify({peers:[profile]}))
  mkdirSync(join(home,'logs/lifecycle'),{recursive:true})
  writeFileSync(join(home,'logs/lifecycle/codex-demo.log'),'hot')
  function make(id:string,at:number,fields:object={},...rows:object[]){
    const path=join(dir,'rollout-'+id+'.jsonl')
    const meta={type:'session_meta',timestamp:stamp(at),payload:{cwd:home,id,session_id:id,source:'cli',thread_source:'user',...fields}}
    writeFileSync(path,lines(meta,...rows))
    return path
  }
  const store=new TurnStore(join(home,'turns'))
  const e=new ActivityEngine({env,onTurnComplete:t=>store.append(t)})
  const live:ActivityEvent[]=[]
  const watch=()=>e.subscribe(peer,row=>live.push(row))
  const tick=()=>{(e as any).tick((e as any).watchers.get(peer))}
  return {peer,profile,env,home,make,e,watch,live,tick,store}
}

test('Codex roots only: resume, competing sources, scoped history and preview worker use the same session windows',()=>lab(async s=>{
  const previous=s.make(crypto.randomUUID(),1000)
  const resumed=s.make(parent,2000,{pad:'x'.repeat(280000)},start())
  utimesSync(previous,1,1)
  const recent=Date.now()/1000-5
  utimesSync(resumed,recent,recent)
  for(const fields of [worker,{source:worker.source},{thread_source:'subagent'},{parent_thread_id:parent},
    {session_id:parent},{source:'exec'},{source:'vscode'},{source:{custom:'test'}}]){
    s.make(crypto.randomUUID(),3000,fields)
    expect(codexTranscriptPath(s.home,s.env)).toBe(resumed)
  }
  expect(recentSessionStarts(s.peer,2,s.env)).toEqual([2000,1000])
  const ledger=new HistoryStore(join(s.home,'messages'))
  ledger.append({peer:s.peer,dir:'in',ts:stamp(1500),text:'prior',id:1})
  const svc=previewService(s.env,ledger);svc.fleet([s.profile])
  expect(await svc.list()).toMatchObject([{text:'prior'}])
  // Same inode, new evidence; an old cached classification is not a lease.
  s.make(parent,2000,worker)
  expect(codexTranscriptPath(s.home,s.env)).toBeNull()
}))

test('Codex rolling SSE: no parent rebind, token flicker, hidden data or child work lost on replay/reload',()=>lab(s=>{
  const launch=item({type:'SubAgentActivity',kind:'started',agent_thread_id:child,id:'launch',agent_path:'DO_NOT_SHOW'})
  const done=item({type:'SubAgentActivity',kind:'completed',agent_thread_id:child,id:'subagent-completed-'+other})
  const file=s.make(parent,1000,{},start(),item(message('cause')),call('shell'),tokens(198802),launch,launch)
  s.watch();s.tick()
  const a=s.make(child,2000,worker,start(),call('copied'),tokens(1),
    event('task_started',{turn_id:other,root_turn_id:turn}),call('exec','js',{type:'custom_tool_call',input:'DO_NOT_SHOW'}),tokens(73674))
  s.tick()
  const b=s.make(sibling,3000,worker,start(other),tokens(55347))
  s.tick()
  append(a,item({type:'CommandExecution',id:'exec-1',command:['sh','-c','DO_NOT_SHOW']},child,other),
    event('task_complete',{turn_id:other,root_turn_id:turn}))
  append(b,end(other));s.tick()
  append(file,done,done,call('read'));s.tick()
  expect(s.live.filter(x=>x.kind==='turn-start')).toHaveLength(1)
  expect(s.live.filter(x=>x.kind==='tokens').map(x=>x.tokens)).toEqual([198802])
  expect(s.live.filter(x=>x.kind==='tool').map(x=>x.tool)).toEqual(['shell','read'])
  expect(s.live.filter(x=>x.kind==='inbound')).toMatchObject([{body:'cause'}])
  const messages=s.live.filter(x=>x.kind==='text').map(x=>x.text)
  expect(messages).toHaveLength(2)
  expect(messages[1]).toContain('Shell')
  expect(messages[1]).toContain('JavaScript')
  expect(JSON.stringify(s.live)).not.toMatch(/DO_NOT_SHOW|copied|55347|73674/)
  const replay:ActivityEvent[]=[]
  s.e.subscribe(s.peer,x=>replay.push(x))()
  expect(replay).toEqual(s.live)
  append(file,end());s.tick();s.tick()
  const restored=new TurnStore(join(s.home,'turns'));restored.load()
  expect(restored.query()).toMatchObject([{tokens:198802,steps:[{tool:'shell'},{text:messages[0]},{text:messages[1]},{tool:'read'}]}])
}))

test('Codex: foreign carriers, tool results, terminal and copied boundaries cannot change a parent turn',()=>lab(s=>{
  const file=s.make(parent,1000,{},start())
  const reader=createRichReader(file,'codex')!
  append(file,item(message('FOREIGN'),child),item(message('FOREIGN'),parent,other),item(message('real')),
    call('shell'),call('FOREIGN','x',{thread_id:child}),tokens(198802),tokens(73674,{turn_id:other}),
    {...tokens(55347),type:'response_item'},event('agent_message',{turn_id:other,message:'FOREIGN'}),
    event('task_started',{thread_id:child,turn_id:other}),event('task_complete',{turn_id:other}),
    event('turn_aborted',{thread_id:child,turn_id:turn}),
    item({type:'CommandExecution',id:'exec-2',command:['sh','-c','echo 1']}))
  const live=reader.poll()
  expect(reader.terminal?.()).toBeFalse()
  expect(live).toMatchObject([{body:'real'},{tool:'shell'},{tokens:198802},{tool:'Shell'}])
  expect(backfillCurrentTurn(file,'codex')).toEqual(live)
  expect(inboundForCurrentTurn(file,'codex')?.body).toBe('real')
}))

test('Codex: a new turn starts clean even if completion and next task are read together',()=>lab(s=>{
  const file=s.make(parent,1000,{},start(),call('first'),tokens(198802))
  s.watch();s.tick()
  append(file,end(),start(other),call('second'));s.tick()
  expect(s.live.filter(x=>x.kind==='turn-start')).toHaveLength(2)
  expect(s.e.summarySnapshot()).toMatchObject([{busy:true,tool:'second'}])
  append(file,end(other));s.tick();s.tick()
  const turns=s.store.query().sort((a,b)=>a.startedAt-b.startedAt)
  expect(turns).toMatchObject([{tokens:198802,steps:[{tool:'first'}]},{tokens:null,steps:[{tool:'second'}]}])
  expect(turns[0]!.id).not.toBe(turns[1]!.id)
}))

test('Codex: exact action replay and supervised quota cannot derive parent evidence from a helper',()=>lab(async s=>{
  const file=s.make(parent,1000,{},start())
  const request=call('shell')
  const result={type:'response_item',payload:{type:'function_call_output',call_id:'shell',output:'done'}}
  const sample=tokens(55,{rate_limits:{limit_id:'codex',primary:{used_percent:10,window_minutes:300,resets_at:Math.floor(Date.now()/1000)+60}}})
  const source=bindSource(file,'codex',request,nativeParser('codex')!(request))[0] as any
  const get=()=>primary(s.env,s.peer,{runtime:'codex',step:source,sequence:[source],slot:0},null,new AbortController().signal)
  append(file,request,result,sample)
  expect(await get()).toMatchObject({source:'codex'})
  expect(codexSample(file,s.home,0)).toMatchObject([{remaining:90}])
  s.make(parent,1000,{thread_source:'subagent'},start(),request,result,sample)
  expect(await get()).toHaveProperty('unavailable')
  expect(codexSample(file,s.home,0)).toEqual([])
}))

test('Codex: late writes between EOF attach and initial tick are not replayed twice, same-cwd activity cannot steal a bound turn',()=>lab(s=>{
  const file=s.make(parent,1000,{},start(),call('first'))
  s.watch();append(file,call('second'));s.tick()
  s.make(sibling,2000,{},start(other),call('foreigntab'),tokens(73674))
  s.tick()
  append(file,call('third'),tokens(198802),end());s.tick()
  expect(s.live.filter(x=>x.kind==='turn-start')).toHaveLength(1)
  expect(s.live.filter(x=>x.kind==='tool').map(x=>x.tool)).toEqual(['first','second','third'])
  expect(s.store.query()).toMatchObject([{tokens:198802}])
}))

for(const next of [true,false])test('Codex: a task completed between EOF attach and first poll survives'+(next?' beside its successor':''),()=>lab(s=>{
  const file=s.make(parent,1000,{},start(),item(message('before')),call('first'),tokens(198802))
  s.watch()
  append(file,end())
  if(next)append(file,start(other),item(message('after'),parent,other),call('second'))
  s.tick()
  if(next){append(file,end(other));s.tick()}
  const rows=s.store.query().sort((a,b)=>a.startedAt-b.startedAt)
  expect(rows).toHaveLength(next?2:1)
  expect(rows[0]).toMatchObject({inbound:{body:'before'},tokens:198802,steps:[{tool:'first'}]})
  if(next)expect(rows[1]).toMatchObject({inbound:{body:'after'},tokens:null,steps:[{tool:'second'}]})
}))

test('Codex: no resurrection of a sealed turn when subscribing between tasks',()=>lab(s=>{
  const file=s.make(parent,1000,{},start(),item(message('sealed')),call('prior'),tokens(555),end())
  s.watch()
  append(file,start(other),item(message('new'),parent,other),call('current'))
  s.tick()
  expect(s.live.map(x=>x.kind)).toEqual(['turn-start','inbound','tool'])
  expect(JSON.stringify(s.live)).not.toMatch(/sealed|prior/)
}))

test.skipIf(process.platform!=='darwin')('Codex: supervised PID+descriptor selects an older CLI when another fresh root and open child share its cwd',()=>lab(async s=>{
  const file=s.make(parent,1000,{},start(),call('real'),tokens(198802))
  const now=Date.now()/1000-2
  utimesSync(file,now,now)
  s.make(sibling,2000,{},start(other),call('foreigntab'),tokens(73674))
  const helper=s.make(child,3000,worker,start(other),call('helper'),tokens(55347))
  const supervisor=spawn('/bin/sh',['-c',
    `/bin/sh -c 'exec 3<"$1" 4<"$2" || exit 1; echo ready; exec /bin/cat >/dev/null' child "$1" "$2"; exit $?`,
    'supervisor',file,helper],{stdio:['pipe','pipe','inherit']})
  const closed=once(supervisor,'close')
  try{
    await once(supervisor.stdout,'data',{signal:AbortSignal.timeout(2500)})
    const pid=String(supervisor.pid)
    const started=execFileSync('/bin/ps',['-o','lstart=','-p',pid],{env:{LC_ALL:'C'},encoding:'utf8'}).trim()
    mkdirSync(join(s.home,'state/supervisor'),{recursive:true})
    writeFileSync(join(s.home,'state/supervisor/codex-demo.pid'),pid+' '+started)
    s.watch();s.tick()
    for(let n=0;!s.live.length&&n<100;n++){
      await Bun.sleep(25)
      s.tick()
    }
    expect(s.live.filter(x=>x.kind==='tool').map(x=>x.tool)).toEqual(['real'])
    expect(s.live.filter(x=>x.kind==='tokens').map(x=>x.tokens)).toEqual([198802])
  }finally{
    supervisor.stdin.end()
    await closed
  }
}),8000)
