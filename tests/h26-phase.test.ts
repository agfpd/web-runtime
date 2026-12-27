import {expect,test} from 'bun:test'
import {appendFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ActivityEngine,claudeRichEvents,codexRichEvents,newOpencodeReducer,type ActivityEvent} from '../src/activity.ts'
import {ToolDetails} from '../src/toolDetails.ts'
import {TurnStore} from '../src/history.ts'

const parent=crypto.randomUUID(),turn=crypto.randomUUID()
const event=(type:string,rest:object={})=>({type:'event_msg',payload:{type,turn_id:turn,...rest}})
const item=(type:string,rest:object={})=>event('item_completed',{thread_id:parent,item:{id:crypto.randomUUID(),type,...rest}})
const start=event('task_started')
const end=(last_agent_message:string|null=null,rest:object={})=>event('task_complete',{last_agent_message,...rest})
const say=(text:string,phase?:string,id:string=crypto.randomUUID())=>item('AgentMessage',{id,phase,content:[{type:'Text',text}]})
const answer=(text:string,rest:object={})=>({type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',
  content:[{type:'output_text',text}],...rest}})
const incoming=(from:string,runtime:string,text:string)=>item('UserMessage',{content:[{type:'text',
  text:'<iap from="'+from+'" runtime="'+runtime+'">\n<msg>'+text+'</msg>\n</iap>'}]})
const send=(text:string,accepted=true)=>item('McpToolCall',{server:'iapeer',tool:'send_to_peer',status:'completed',
  arguments:{personality:'owner',runtime:'web',message:text},result:{structuredContent:{ok:accepted,
    delivered_to:{personality:'owner',runtime:'web'}}}})

function run(initial:object[],...polls:object[][]){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'web-speech-')))
  const env={HOME:dir,IAPEER_ROOT:dir,WEB_RUNTIME_IAPEER_BIN:dir+'/no-bin',IAPEER_TEST_SANDBOX:'1'}
  const peer='demo',path=join(dir,'.codex/sessions/rollout-'+parent+'.jsonl'),store=join(dir,'ledger')
  const turns=new TurnStore(store),project=new ToolDetails(env)
  const e=new ActivityEngine({env,ownerPersonality:'owner',onTurnComplete:t=>turns.append(t)})
  const append=(...rows:object[])=>appendFileSync(path,rows.map(row=>JSON.stringify({timestamp:new Date().toISOString(),...row})+'\n').join(''))
  try{
    mkdirSync(join(dir,'.codex/sessions'),{recursive:true})
    mkdirSync(join(dir,'logs/lifecycle'),{recursive:true})
    writeFileSync(join(dir,'logs/lifecycle/codex-demo.log'),'working')
    writeFileSync(join(dir,'peers-profiles.json'),JSON.stringify({peers:[{personality:peer,cwd:dir,default_runtime:'codex'}]}))
    append({type:'session_meta',payload:{source:'cli',cwd:dir,id:parent,session_id:parent}},...initial)
    const raw:ActivityEvent[]=[]
    const sse:any[]=[]
    e.subscribe(peer,row=>{raw.push(row);sse.push(project.event(row))})
    for(const batch of polls){
      append(...batch)
      ;(e as any).tick((e as any).watchers.get(peer))
    }
    const replay:any[]=[]
    e.subscribe(peer,row=>replay.push(project.event(row)))
    const restarted=new TurnStore(store)
    restarted.load()
    const history:any[]=restarted.query().map(t=>project.history(t))
    return {raw,sse,replay,history}
  }finally{e.stop();rmSync(dir,{recursive:true,force:true})}
}

const collaborate=(name:string,call_id:string,namespace='collaboration')=>({type:'response_item',
  payload:{type:'function_call',namespace,name,call_id,arguments:'{"target":"/root/wrong","message":"NEVER_SHOW"}'}})
const receipt=(call_id:string,output='')=>({type:'response_item',payload:{type:'function_call_output',call_id,output}})
const helper=(kind:string,id:string,rest:object={})=>item('SubAgentActivity',{kind,id,agent_path:'/root/station',
  agent_thread_id:crypto.randomUUID(),prompt:'NEVER_SHOW',...rest})

for(const attach of ['early','mid'] as const)test('Parent helper requests collapse into named lifecycle steps: '+attach,()=>{
  const launch=helper('started','call_a')
  const send=helper('interacted','call_b')
  const first=[start,collaborate('spawn_agent','call_a'),launch,launch,receipt('call_a'),collaborate('send_message','call_b')]
  const progress=[send,send,receipt('call_b'),collaborate('followup_task','call_c'),helper('interacted','call_c'),receipt('call_c'),
    helper('interacted','no-call'),helper('completed','done')]
  const result=run(attach==='mid'?first:[],attach==='mid'?[]:first,progress,[end()])
  const {sse,history,replay}=result
  const rows=['Запущен','Сообщение','Дополнение','Взаимодействие','Завершено'].map(verb=>
    ({kind:'text',phase:'helper',text:'Помощник · '+verb+' · Агент: Station'}))
  expect(sse.slice(1,-1)).toMatchObject(rows)
  expect(replay).toEqual(sse)
  expect(history[0].steps).toMatchObject(rows)
  expect(JSON.stringify(result)).not.toMatch(/NEVER_SHOW|\/root|call_[abc]|agent_thread_id|detailId/)
})

test('Only short direct agent names survive, no assignment, path, ID, credential or new lifecycle kind',()=>{
  const rejected=[null,{},123,'/root/','/root/agent/path','guest','/root/../agent','/root/a__b','/root/a_','/root/name\n',
    '/root/Station','/root/abc_🙂','/root/0bot','/root/'+crypto.randomUUID(),'/root/'+'z'.repeat(33),
    '/root/deadbeef','/root/sk_test_abc','/root/api_key_123','/root/github_pat_abc','/root/ghp_123',
    '/root/token_banana','/root/secret_abc','/root/bearer_foo','/root/private_key_123','/root/user_password_abc']
  const {history,sse}=run([],[start,...rejected.map((agent_path,i)=>helper('started','id'+i,{agent_path})),
    helper('unexpected','new'),helper('completed','done',{agent_path:'/root/voice_limits'}),end()])
  const expected=[...rejected.map(()=>'Помощник · Запущен'),'Помощник · Завершено · Агент: Voice limits']
  expect(sse.slice(1,-1).map(e=>e.text)).toEqual(expected)
  expect(history[0].steps.map((e:any)=>e.text)).toEqual(expected)
})

test('Unpaired or failed collaboration calls remain visible without bodies; other namespaces and wait are not merged',()=>{
  const result=run([],[start,collaborate('send_message','bad'),helper('interacted','bad',{error:'NEVER_SHOW'}),receipt('bad','Error: NEVER_SHOW'),
    collaborate('spawn_agent','other'),receipt('other','Error: NEVER_SHOW'),
    collaborate('send_message','lost'),receipt('lost'),collaborate('followup_task','aborted'),end()])
  const expected=[{tool:'send_message',outcome:'failed',isError:true},{tool:'spawn_agent',outcome:'failed',isError:true},
    {tool:'send_message',outcome:'unknown'},{tool:'followup_task',outcome:'unknown'}]
  expect(result.sse.slice(1,-1)).toMatchObject(expected)
  expect(result.history[0].steps).toMatchObject(expected)
  expect(JSON.stringify(result)).not.toMatch(/NEVER_SHOW|\/root|callId/)
  const {history}=run([],[start,collaborate('send_message','a','other'),helper('interacted','a'),receipt('a'),
    collaborate('wait','b'),helper('interacted','b'),receipt('b'),end()])
  expect(history[0].steps).toMatchObject([{tool:'send_message'},{text:'Помощник · Взаимодействие · Агент: Station'},
    {tool:'wait'},{text:'Помощник · Взаимодействие · Агент: Station'}])
})

test('Conflicting IDs and out-of-order evidence never infer a direction; explicit late failure remains visible',()=>{
  const result=run([],[start,collaborate('send_message','one'),collaborate('followup_task','one'),
    helper('interacted','one'),receipt('one'),collaborate('send_message','two'),helper('interacted','other'),
    helper('interacted','two'),receipt('two','Tool error: NEVER_SHOW'),end()])
  const neutral={text:'Помощник · Взаимодействие · Агент: Station'}
  expect(result.history[0].steps).toMatchObject([neutral,{tool:'send_message',outcome:'unknown'},neutral,
    {text:'Помощник · Сообщение · Агент: Station'},{tool:'send_message',outcome:'failed',isError:true}])
  expect(JSON.stringify(result)).not.toMatch(/NEVER_SHOW|\/root|callId/)
})

for(const attach of ['early','mid'] as const)test('Web cause holds its slot before a mid-turn IAP: '+attach,()=>{
  const first=[start,incoming('owner','web','OWNER_DUPLICATE'),say('Checking','commentary'),
    item('SubAgentActivity',{kind:'started',agent_thread_id:crypto.randomUUID(),agent_path:'NEVER_SHOW'})]
  const progress=[incoming('reviewer','codex','Approved'),say('Next','commentary'),send('One'),
    incoming('owner','web','OWNER_DUPLICATE'),send('Two'),send('Three',false)]
  const {sse,history,replay}=run(attach==='mid'?[...first,...progress]:[],attach==='mid'?[]:first,attach==='mid'?[]:progress,[end()])
  expect(sse.map(e=>e.kind)).toEqual(['turn-start','text','text','inbound-step','text','tool','tool','tool','turn-end'])
  expect(sse.at(-1)).not.toHaveProperty('finalSeq')
  expect(replay).toEqual(sse)
  expect(history).toHaveLength(1)
  expect(history[0].inbound).toBeUndefined()
  expect(history[0].steps).toMatchObject([
    {kind:'text',phase:'commentary',text:'Checking'},{kind:'text',phase:'helper'},
    {kind:'inbound',body:'Approved'},{kind:'text',phase:'commentary',text:'Next'},
    {outbound:true,outcome:'accepted',input:'One'},{outbound:true,outcome:'accepted',input:'Two'},
    {outbound:true,outcome:'failed',input:'Three',isError:true}])
  expect(JSON.stringify({sse,history})).not.toMatch(/NEVER_SHOW|OWNER_DUPLICATE/)
})

test('Only explicit public speech, not terminal or role copies; repeated typed id is not another reply',()=>{
  const final=say('Result','final_answer')
  const {sse,history}=run([], [start,event('agent_message',{phase:'commentary',message:'Progress'}),
    say('NEVER_SHOW','analysis'),answer('NEVER_SHOW'),say('password=NEVER_SHOW','commentary'),
    final,final,end('Result')])
  const rows=[{text:'Progress',phase:'commentary'},{text:'[Restricted]',phase:'commentary'},{text:'Result',phase:'final_answer'}]
  expect(sse.filter(e=>e.kind==='text')).toMatchObject(rows)
  expect(history[0].steps).toMatchObject(rows)
  expect(JSON.stringify({sse,history})).not.toContain('NEVER_SHOW')
})

for(const attach of [false,true])test('Late confirmation refers to emitted seq, survives replay and reload: attach='+attach,()=>{
  const before=[start,say('Working','commentary'),say('Done',undefined,'msg1')]
  const {sse,history,replay,raw}=run(attach?before:[],attach?[]:before,[answer('Done',{id:'msg1'})],[end('Done')])
  expect(sse.map(e=>e.kind)).toEqual(['turn-start','text','text','turn-end'])
  expect(sse[2].phase).toBeUndefined()
  expect(sse[3].finalSeq).toBe(sse[2].seq)
  expect(history[0].steps).toMatchObject([{phase:'commentary'},{text:'Done',phase:'final_answer'}])
  expect(replay).toEqual(sse)
  expect(JSON.stringify({raw,sse,history})).not.toMatch(/digest|msg1|confirm-final/)
})

test('Missing, mismatched, empty, foreign or failed terminal cannot elevate commentary to an answer',()=>{
  const spoken=say('Hi',undefined,'msg1')
  for(const batch of [
    [spoken,end('Hi')],[spoken,answer('Hi'),end()],[spoken,answer('Hi'),end('Hi',{error:{}})],
    [spoken,answer('Hi'),end('NEVER_SHOW')],[spoken,answer('Hi',{id:'msg2'}),end('Hi')],
    [spoken,answer('Hi',{phase:'commentary'}),end('Hi')],[spoken,answer('Hi',{turn_id:'foreign'}),end('Hi')],
    [spoken,answer('Hi'),event('error'),end('Hi')],[say('Hi','commentary'),answer('Hi'),end('Hi')],
    [spoken,answer('Hi'),end('Hi',{turn_id:'foreign'}),end()],
  ]){
    const {sse,history}=run([],[start,...batch])
    expect(sse.at(-1).kind).toBe('turn-end')
    expect(sse.at(-1).finalSeq).toBeUndefined()
    expect(history[0].steps[0].phase).not.toBe('final_answer')
    expect(JSON.stringify({sse,history})).not.toContain('NEVER_SHOW')
  }
})

test('An answer witness never crosses a task even when two closures share a poll',()=>{
  const next=crypto.randomUUID()
  const {sse,history}=run([],[start,answer('Same'),say('Same'),end('Same'),
    event('task_started',{turn_id:next}),event('agent_message',{turn_id:next,message:'Same'}),end('Same',{turn_id:next})])
  const done=sse.filter(x=>x.kind==='turn-end')
  expect(done).toHaveLength(2)
  expect(done[0].finalSeq).toBe(sse[1].seq)
  expect(done[1].finalSeq).toBeUndefined()
  expect(history.map(t=>t.steps[0].phase)).toEqual(['final_answer',undefined])
})

test('Public projection allowlists phases and safe prior sequence numbers only',()=>{
  const view=new ToolDetails({IAPEER_ROOT:tmpdir(),HOME:tmpdir()})
  const base={peer:'demo',ts:'2026-06-01',turnId:'demo:1',seq:4}
  expect(view.event({...base,kind:'text',phase:'NEVER_SHOW' as any,text:'plain'})).not.toHaveProperty('phase')
  for(const finalSeq of [0,-1,1.5,4,10,Number.MAX_SAFE_INTEGER+1]){
    expect(view.event({...base,kind:'turn-end',finalSeq,steps:1,durationMs:10,tokens:null})).not.toHaveProperty('finalSeq')
  }
  expect(codexRichEvents(say('NEVER_SHOW','helper'))).toEqual([])
  expect(codexRichEvents(event('agent_message',{message:'plain'}))).toMatchObject([{text:'plain'}])
})

test('Provider evidence: Claude end_turn and stop on a completed OpenCode message, not thinking or tool-calls',()=>{
  const assistant=(stop_reason:string)=>claudeRichEvents({type:'assistant',message:{stop_reason,
    content:[{type:'thinking',thinking:'NEVER_SHOW'},{type:'text',text:'Hi'}]}})
  expect(assistant('end_turn')).toMatchObject([{kind:'thinking'},{kind:'text',phase:'final_answer'}])
  expect(assistant('tool_use')[1]).toMatchObject({phase:'commentary'})
  expect(assistant('max_tokens')[1]).not.toHaveProperty('phase')
  const rows=readFileSync(join(import.meta.dir,'fixtures','opencode-1.19.3-native-events.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x))
  for(const finish of ['stop','tool-calls']){
    const r=newOpencodeReducer()
    const events=rows.flatMap(({type,properties},i)=>{
      if(properties.info?.finish)properties.info.finish=finish
      return r.visible({schema:1,seq:i+1,sessionID:properties.sessionID,time:i,type,properties})
    })
    expect(events.filter(e=>e.kind==='text')).toHaveLength(2)
    expect(events.filter(e=>e.kind==='confirm-final')).toHaveLength(finish==='stop'?2:0)
  }
})
