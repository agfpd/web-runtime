import {test,expect} from 'bun:test'
import {appendFileSync,mkdtempSync,writeFileSync,rmSync,realpathSync,mkdirSync,utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {claudeInfo,claudeSample,codexModel,codexSample,opencodeModel} from '../src/runtimeLimits.ts'

test('only the matched session, its cwd and this launch can contribute quota',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'limits-')))
  try{
    const sid=crypto.randomUUID(),start=Date.now()-2000,child={pid:123,start,token:'test'}
    const reset=Math.floor(Date.now()/1000)+900
    const session=join(root,'sessions','123.json'),file=join(root,'state-'+sid+'.json')
    const put=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data)+'\n')
    mkdirSync(join(root,'sessions'))
    put(session,{pid:child.pid,cwd:root,sessionId:sid})
    const data={session_id:sid,cwd:root,model:{id:'claude-opus-4-6'},effort:{level:'max'},rate_limits:{
      five_hour:{used_percentage:12.1,resets_at:reset},seven_day:{used_percentage:33,resets_at:1}
    }}
    put(file,data)
    put(join(root,'state.json'),data)
    const sample=()=>claudeSample(root,root,root,child)
    const info=()=>claudeInfo(root,root,root,child)
    expect(sample()).toEqual([{minutes:300,remaining:87,resetAt:reset}])
    expect(info()).toEqual({limits:sample(),model:{model:'claude-opus-4-6',effort:'max'}})
    const usage={input_tokens:180,cache_read_input_tokens:40000,cache_creation_input_tokens:2000,output_tokens:300}
    const measured=(current_usage:unknown,context_window_size:unknown=200000)=>{
      put(file,{...data,context_window:{current_usage,context_window_size,total_input_tokens:99999}})
      return info()
    }
    const model={model:'claude-opus-4-6',effort:'max'}
    expect(measured(usage)).toEqual({limits:sample(),model:{...model,contextUsed:42180,contextWindow:200000}})
    for(const invalid of [null,{}, {...usage,input_tokens:1.5},{...usage,cache_read_input_tokens:-1},
      {...usage,input_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0}]){
      expect(measured(invalid)).toEqual({limits:sample(),model})
    }
    expect(measured(usage,null).model).toEqual(model)
    expect(measured({...usage,cache_read_input_tokens:0},1000000).model).toEqual({...model,contextUsed:2180,contextWindow:1000000})
    put(file,{...data,rate_limits:undefined,effort:{level:'future'}})
    expect(info()).toEqual({limits:[],model:{model:'claude-opus-4-6'}})
    put(file,{...data,model:{id:'sk-test-key'},effort:{level:'medium'}})
    expect(info()).toEqual({limits:sample(),model:{effort:'medium'}})
    put(file,{...data,session_id:crypto.randomUUID()})
    expect(sample()).toEqual([])
    expect(info().model).toBeUndefined()
    put(file,{...data,cwd:tmpdir()})
    expect(sample()).toEqual([])
    put(file,data);utimesSync(file,1,1)
    expect(()=>sample()).toThrow()
    const rollout=join(root,'rollout-'+sid+'.jsonl')
    const rows=(id:string,cwd:string)=>writeFileSync(rollout,[
      {type:'session_meta',payload:{id,cwd}},
      {type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'token_count',rate_limits:{
        limit_id:'codex',primary:{used_percent:22,window_minutes:300,resets_at:reset}
      }}}
    ].map(o=>JSON.stringify(o)).join('\n')+'\n')
    rows(sid,root)
    expect(codexSample(rollout,root,start)).toEqual([{minutes:300,remaining:78,resetAt:reset}])
    expect(codexSample(rollout,root,Date.now()+1000)).toEqual([])
    rows(crypto.randomUUID(),root)
    expect(codexSample(rollout,root,start)).toEqual([])
    rows(sid,tmpdir())
    expect(codexSample(rollout,root,start)).toEqual([])
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('root model survives a long turn, tracks complete appended contexts and never reuses another launch',async()=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'model-')))
  try{
    const sid=crypto.randomUUID(),file=join(cwd,'rollout-'+sid+'.jsonl'),start=Date.now()-2000
    const row=(type:string,payload:object,extra={})=>JSON.stringify({timestamp:new Date().toISOString(),type,payload,...extra})+'\n'
    const head=row('session_meta',{id:sid,cwd,source:'cli'})
    const task=(id:string)=>row('event_msg',{type:'task_started',turn_id:id})
    const context=(payload={},extra={})=>row('turn_context',{model:'child',effort:'low',turn_id:'one',...payload},extra)
    const model={model:'gpt-6.3-astra',effort:'ultra'}
    writeFileSync(file,head+task('one')+context(model)+row('response_item',{output:'x'.repeat(9*1024*1024)}))
    const read=()=>codexModel(file,cwd,start)
    expect(codexSample(file,cwd,start)).toEqual([])
    expect(await read()).toEqual(model)
    expect(await read()).toEqual(model)
    appendFileSync(file,context({thread_id:crypto.randomUUID()})+context({turn_id:'other'})+
      context({root_turn_id:'parent'})+context({session_id:'foreign'})+context({agent_path:'/root/child'})+
      context({},{isSidechain:true})+context({},{timestamp:new Date(0).toISOString()})+
      context({},{timestamp:new Date(Date.now()+60000).toISOString()}))
    expect(await read()).toEqual(model)
    appendFileSync(file,task('two')+context({...model,turn_id:'two',effort:'medium'}).slice(0,-1))
    expect(await read()).toBeUndefined()
    appendFileSync(file,'\n'+row('event_msg',{type:'task_complete',turn_id:'two'}))
    expect(await read()).toEqual({...model,effort:'medium'})
    expect(await codexModel(file,cwd,Date.now()+1000)).toBeUndefined()
    expect(await codexModel(file,tmpdir(),start)).toBeUndefined()
    writeFileSync(file,row('session_meta',{id:sid,cwd,source:{subagent:{}}})+context(model))
    expect(await read()).toBeUndefined()
    writeFileSync(file,head+task('one')+context({model:'gpt-6',effort:'custom'}))
    expect(await read()).toEqual({model:'gpt-6'})
    writeFileSync(file,head+task('one')+context(model)+row('response_item',{text:'rewrite'.repeat(100)}))
    expect(await read()).toEqual(model)
    for(const id of ['../path','provider/model','sk-short','token_payload','secret-key','<tag>','x'.repeat(65),'abc\ndef',crypto.randomUUID()]){
      appendFileSync(file,context({model:id,effort:'invalid'}))
      expect(await read()).toBeUndefined()
    }
  }finally{rmSync(cwd,{recursive:true,force:true})}
})

test('context is the latest complete root input/window pair, not cumulative, cached twice, or pre-compaction',async()=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'context-')))
  try{
    const sid=crypto.randomUUID(),file=join(cwd,'rollout-'+sid+'.jsonl'),start=Date.now()-2000
    const row=(type:string,payload:object,extra={})=>JSON.stringify({timestamp:new Date().toISOString(),type,payload,...extra})+'\n'
    const event=(type:string,p={},extra={})=>row('event_msg',{type,...p},extra)
    const model={model:'gpt-6.3-astra',effort:'ultra'}
    const header=row('session_meta',{id:sid,cwd,source:'cli'})
    const first=event('task_started',{turn_id:'A'})+row('turn_context',{turn_id:'A',...model})
    const usage=(input:unknown,capacity:unknown,p={},extra={})=>event('token_count',{info:{
      last_token_usage:{input_tokens:input,cached_input_tokens:41000,output_tokens:300},
      model_context_window:capacity,total_token_usage:{input_tokens:9000000}},...p},extra)
    const read=async(s='')=>{
      if(s)appendFileSync(file,s)
      return codexModel(file,cwd,start)
    }
    const expected={...model,contextUsed:42180,contextWindow:258400}
    writeFileSync(file,header+first+usage(42180,258400)+row('response_item',{output:'x'.repeat(3*1024*1024)}))
    expect(await read()).toEqual(expected)
    expect(await read()).toEqual(expected)
    const foreign=[{turn_id:'B'},{root_turn_id:'B'},{thread_id:'child'},{session_id:'other'},
      {agent_path:'/root/child'},{parent_thread_id:sid},{isSidechain:true}]
    expect(await read(foreign.map(p=>usage(50,99,p)).join('')+usage(50,99,{},{isSidechain:true})+
      usage(50,99,{},{timestamp:new Date(0).toISOString()})+usage(50,99,{},{timestamp:new Date(Date.now()+60000).toISOString()}))).toEqual(expected)
    expect(await read(row('compacted',{replacement_history:[],latest_token_usage_record:{input_tokens:42}}))).toEqual(model)
    expect(await read(row('turn_context',{turn_id:'A',...model})+usage(0,258400))).toEqual(model)
    expect(await read(usage(1322,258400).slice(0,-1))).toEqual(model)
    expect(await read('\n')).toEqual({...expected,contextUsed:1322})
    expect(await read(event('context_compacted'))).toEqual(model)
    for(const [used,window] of [[42,null],[null,100],[10,0],[-1,99],[1.5,50],['23',50],[23,'50'],[51,50],[1,1e9+1]])
      expect(await read(usage(42180,258400)+usage(used,window))).toEqual(model)
    expect(await read(usage(42180,258400)+event('token_count',{info:null}))).toEqual(model)
    expect(await read(usage(42180,258400)+row('turn_context',{turn_id:'A',model:'other'}))).toEqual({model:'other'})
    expect(await read(usage(4,10)+event('task_complete',{turn_id:'A'})+usage(6,20))).toEqual({model:'other',contextUsed:4,contextWindow:10})
    expect(await read(row('compacted',{thread_id:'child'}))).toEqual({model:'other',contextUsed:4,contextWindow:10})
    expect(await read(row('compacted',{})+usage(6,20))).toEqual({model:'other'})
    expect(await read(event('task_started',{turn_id:'B'})+usage(15,16))).toBeUndefined()
    expect(await read(row('turn_context',{turn_id:'B',...model})+usage(42180,258400)+event('turn_aborted',{turn_id:'B'}))).toEqual(model)
    writeFileSync(file,header+first)
    expect(await read()).toEqual(model)
    expect(await codexModel(file,cwd,Date.now()+1000)).toBeUndefined()
  }finally{rmSync(cwd,{recursive:true,force:true})}
})

test.skipIf(process.platform!=='darwin')('runtimeLimits matches Fleet + supervised descriptor, never launch config or another open thread',async()=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'limits-owner-')))
  const env={HOME:home,IAPEER_ROOT:home}
  const peer={personality:'demo',intelligence:'artificial',default_runtime:'codex',cwd:home}
  const rt={runtime:'codex',status:'live',agent:true,model:'from-config'}
  const api=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>Response.json({peers:[{...peer,runtimes:[rt]}]})})
  for(const dir of ['state/iapeer','state/supervisor','.codex/sessions'])mkdirSync(join(home,dir),{recursive:true})
  writeFileSync(join(home,'state/iapeer/router.json'),JSON.stringify({fleet:1,tcp:api.url.origin}))
  writeFileSync(join(home,'peers-profiles.json'),JSON.stringify({peers:[peer]}))
  const make=(id:string,extra={})=>{
    const f=join(home,'.codex/sessions/rollout-'+id+'.jsonl')
    writeFileSync(f,JSON.stringify({type:'session_meta',payload:{id,cwd:home,source:'cli',...extra}})+'\n')
    return f
  }
  const sid=crypto.randomUUID(),root=make(sid),child=make(crypto.randomUUID(),{parent_thread_id:sid,session_id:sid})
  const sup=spawn('/bin/sh',['-c',
    "/bin/sh -c 'exec 3<\"$1\" 4<\"$2\" || exit 1; echo ready; exec /bin/cat >/dev/null' child \"$1\" \"$2\"; exit $?",
    'supervisor',root,child],{stdio:['pipe','pipe','inherit']})
  const closed=once(sup,'close')
  // bun test picks UTC; /bin/ps lstart and the deployed service use host time.
  const sample=async(legacy=false)=>{
    const src="import {runtimeLimits} from './src/runtimeLimits.ts';console.log(JSON.stringify(await runtimeLimits('demo',process.env,"+legacy+")))"
    const child=Bun.spawn([process.execPath,'-e',src],{cwd:join(import.meta.dir,'..'),env,stdout:'pipe'})
    const result=await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    return JSON.parse(result)
  }
  try{
    await once(sup.stdout,'data',{signal:AbortSignal.timeout(2500)})
    const pid=String(sup.pid)
    const started=execFileSync('/bin/ps',['-o','lstart=','-p',pid],{env:{LC_ALL:'C'},encoding:'utf8'}).trim()
    writeFileSync(join(home,'state/supervisor/codex-demo.pid'),pid+' '+started)
    const context=(file:string,model:string,effort:string)=>appendFileSync(file,
      JSON.stringify({type:'turn_context',timestamp:new Date().toISOString(),payload:{model,effort,turn_id:'turn'}})+'\n')
    context(child,'worker','ultra')
    const empty={codex:[],claude:[]}
    expect(await sample()).toEqual(empty)
    context(root,'gpt-6.3-astra','medium')
    expect(await sample()).toEqual({...empty,models:{codex:{model:'gpt-6.3-astra',effort:'medium'}}})
    const usage=(file:string,n:number)=>appendFileSync(file,JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),
      payload:{type:'token_count',info:{last_token_usage:{input_tokens:n},model_context_window:258400}}})+'\n')
    usage(root,42180)
    usage(child,252000)
    expect(await sample()).toEqual({...empty,models:{codex:{model:'gpt-6.3-astra',effort:'medium',contextUsed:42180,contextWindow:258400}}})
    expect(await sample(true)).toEqual(empty)
    rt.status='stopped'
    expect(await sample()).toEqual(empty)
    rt.status='live'
    writeFileSync(join(home,'state/supervisor/codex-demo.pid'),'wrong')
    expect(await sample()).toEqual(empty)
  }finally{
    sup.stdin.end()
    await closed
    api.stop(true)
    rmSync(home,{recursive:true,force:true})
  }
},8000)

test('OpenCode only reports the matching live plugin state, not provider, launch settings or a child',()=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'model-')))
  try{
    const rt={runtime:'opencode',agent:true,private_dir:cwd,status:'live',model:'vendor/real-model'}
    const state={schema:1,identity:'opencode-alfa',cwd,launchID:'lch_test',sessionID:'ses_A',status:'busy',model:rt.model}
    const model=(extra={},runtime={})=>{
      writeFileSync(join(cwd,'state.json'),JSON.stringify({...state,...extra}))
      return opencodeModel({...rt,...runtime},'alfa',cwd)
    }
    expect(model()).toEqual({model:'real-model'})
    for(const change of [{schema:2},{identity:'opencode-beta'},{cwd:tmpdir()},{status:'starting'},{status:'stopped'},
      {model:'other/child'},{sessionID:null},{launchID:undefined}])expect(model(change)).toBeUndefined()
    for(const change of [{agent:false},{status:'stopped'},{model:'launch/default'},{runtime:'codex'}])
      expect(model({},change)).toBeUndefined()
    for(const id of ['vendor/../private','provider/sk-secret','provider/','foo','/tmp/model'])
      expect(model({model:id},{model:id})).toBeUndefined()
  }finally{rmSync(cwd,{recursive:true,force:true})}
})
