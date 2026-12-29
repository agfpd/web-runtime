import {Database} from 'bun:sqlite'
import {IapRecovery} from '../src/iapRecovery.ts'
import {ToolDetails} from '../src/toolDetails.ts'
import type {StoredTurn} from '../src/history.ts'

import {test,expect} from 'bun:test'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {appendFileSync,mkdirSync,mkdtempSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {activeDialog,readDialog,webInput} from '../src/dialogBinding.ts'
import {ActivityEngine,backfillCurrentTurn,bindSource,codexTranscriptPath,createRichReader,nativeParser,recentSessionStarts,type ActivityEvent} from '../src/activity.ts'
import {codexModel,codexSample} from '../src/runtimeLimits.ts'
import {primary} from '../src/primary.ts'

const uuid=()=>randomUUID() as string
const threadId=uuid(),turn_id=uuid(),peer='demo',identity='codex-demo'
const event=(type:string,fields:object={})=>({type:'event_msg',timestamp:new Date().toISOString(),payload:{type,turn_id,...fields}})
const item=(item:any)=>event('item_completed',{item,thread_id:threadId})
const user=(text:string,client_id=uuid())=>({id:uuid(),type:'UserMessage',client_id,content:[{type:'text',text,text_elements:[]}]})
const client=()=> '0d1a'+uuid().slice(4,14)+'8'+uuid().slice(15)
const iap='<iap from="origin" runtime="codex" ts="00:00:00">\n<msg>literal</msg>\n</iap>'
const assessment='[iapeer assessment v1 id='+uuid()+']\nexample'
const shell=(cmd:string)=>({type:'response_item',timestamp:new Date().toISOString(),
  payload:{type:'function_call',call_id:uuid(),name:'exec_command',arguments:JSON.stringify({cmd})}})
const lines=(...rows:object[])=>rows.map(r=>JSON.stringify(r)+'\n').join('')
const write=(path:string,r:object)=>writeFileSync(path,JSON.stringify(r),{mode:0o600})
function setup(home:string){
  const env={HOME:home,IAPEER_ROOT:home,WEB_RUNTIME_IAPEER_BIN:home+'/no'}
  const dir=join(home,'.codex/sessions/2026/12/27'),run=join(home,'state/supervisor')
  const root=join(run,'dialog',identity),index=join(root,'bindings.json'),path=join(dir,'rollout-'+threadId+'.jsonl')
  mkdirSync(dir,{recursive:true});mkdirSync(join(root,'inputs'),{recursive:true})
  write(join(home,'peers-profiles.json'),{peers:[{personality:peer,cwd:home,default_runtime:'codex'}]})
  const now=Date.now()-2000
  const meta={type:'session_meta',timestamp:new Date(now+814).toISOString(),payload:{id:threadId,session_id:threadId,
    source:'vscode',originator:'codex-tui',thread_source:'user',cwd:home}}
  writeFileSync(path,lines(meta))
  const st=statSync(path),rows=[1,2,3].map(pid=>({pid,parent:0,token:'start'+pid}))
  writeFileSync(join(run,identity+'.pid'),'1 start1\n')
  const b={generation:uuid(),epoch:uuid(),identity,peer,cwd:home,path,threadId,from:0,observedTo:st.size,
    fileKey:st.dev+':'+st.ino,startedAt:now,hostToken:'host:1 start1',ownerPid:2,ownerToken:'start2',tuiPid:3,tuiToken:'start3'}
  const persist=(intervals:any[]=[b],active:string|null=b.epoch)=>write(index,{version:1,identity,generation:b.generation,active,intervals})
  persist()
  function append(...objects:object[]){
    appendFileSync(path,lines(...objects))
    b.observedTo=statSync(path).size
    persist()
  }
  const binding=()=>readDialog(peer,home,env)!.active!
  function proof(u:ReturnType<typeof user>,extra:object={}){
    write(join(root,'inputs',u.client_id+'.json'),{version:1,identity,generation:b.generation,epoch:b.epoch,threadId,
      clientUserMessageId:u.client_id,requestId:uuid(),sha256:createHash('sha256').update(u.content[0].text).digest('hex'),
      itemId:u.id,turnId:turn_id,...extra})
  }
  return {env,dir,index,path,home,meta,rows,b,persist,append,binding,proof,run}
}
async function lab(fn:(s:ReturnType<typeof setup>)=>unknown){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'dialog-binding-')))
  try{await fn(setup(home))}finally{rmSync(home,{recursive:true,force:true})}
}

test('dialog: a vscode header alone never grants a source; unpinned, stale, malformed or foreign evidence vetoes CLI fallback',()=>lab(async s=>{
  expect(codexTranscriptPath(s.home,s.env)).toBeNull()
  const other=uuid(),cli={...s.meta,payload:{...s.meta.payload,id:other,session_id:other,source:'cli'}}
  writeFileSync(join(s.dir,'rollout-'+other+'.jsonl'),lines(cli))
  expect((await activeDialog(peer,s.home,s.env,s.rows))?.threadId).toBe(threadId)
  for(const pid of [1,2,3])expect(await activeDialog(peer,s.home,s.env,s.rows.map(r=>r.pid===pid?{...r,token:'reused'}:r))).toBeNull()
  expect(recentSessionStarts(peer,2,s.env)).toEqual([s.b.startedAt])
  for(const change of [{fileKey:undefined},{fileKey:'0:123'},{peer:'other'},{generation:uuid()},{cwd:s.dir},
    {observedTo:s.b.observedTo+1},{threadId:other},{from:s.b.observedTo+1}]){
    s.persist([{...s.b,...change}])
    expect(await activeDialog(peer,s.home,s.env,s.rows)).toBeNull()
    expect(codexTranscriptPath(s.home,s.env,peer)).toBeNull()
  }
  for(const change of [{source:'exec'},{originator:'other'},{thread_source:'subagent'},{agent_path:'/root/x'},
    {parent_thread_id:uuid()},{forked_from_id:uuid()},{session_id:uuid()},{cwd:s.dir}]){
    writeFileSync(s.path,lines({...s.meta,payload:{...s.meta.payload,...change}}))
    s.append()
    expect(await activeDialog(peer,s.home,s.env,s.rows)).toBeNull()
  }
}))

test('dialog: classify Web before envelope/assessment parsing on stream and backfill; no speech mirrors, real IAP follows in item-id order',()=>lab(s=>{
  const a=user(iap,client()),b=user(assessment,client()),c=user(iap),d=user(iap)
  s.proof(a);s.proof(b)
  s.append(event('task_started'),item(a),item(b),event('user_message',{message:assessment}),
    item({type:'AgentMessage',id:uuid(),content:[{type:'Text',text:'speech'}],phase:'commentary'}),
    event('agent_message',{message:'mirror'}),{type:'response_item',payload:{type:'message',role:'assistant'}},
    item(c),item(c),item(d),shell('pwd'),item({type:'SubAgentActivity',kind:'started',id:uuid(),agent_path:'/root/station',agent_thread_id:uuid()}),
    event('task_complete',{last_agent_message:'not speech'}))
  const bnd=s.binding()
  expect(webInput(bnd,item(a).payload)).toBe('web')
  const stream=createRichReader(s.path,'codex',false,undefined,false,bnd)!.poll()
  expect(stream).toEqual(backfillCurrentTurn(s.path,'codex',1e6,false,undefined,bnd))
  expect(stream.map(e=>e.kind)).toEqual(['inbound-step','inbound-step','tool','text'])
  expect(stream.slice(0,2)).toMatchObject([{boundary:false,body:'literal'},{boundary:false,body:'literal'}])
  expect(stream.at(-1)).toMatchObject({phase:'helper'})
  for(const extra of [{sha256:'bad'},{turnId:uuid()},{itemId:uuid()},{generation:uuid()},{threadId:uuid()}]){
    s.proof(a,extra)
    expect(webInput(bnd,item(a).payload)).toBe('reserved')
    expect(backfillCurrentTurn(s.path,'codex',1e6,false,undefined,bnd)).toEqual(stream)
  }
}))

test('dialog: partial observedTo at attach is retried once, genuine assessment stays hidden; no body-based IAP deduplication',()=>lab(s=>{
  const a=user(iap),b=user(iap)
  s.append(event('task_started'),item(a),item(a),item(b),shell('complete with newline'))
  const grant=s.binding()
  grant.observedTo--
  const reader=createRichReader(s.path,'codex',true,undefined,false,grant)!
  expect(reader.poll()).toEqual([])
  expect(reader.position!()).toBeLessThan(grant.observedTo)
  Object.assign(grant,s.binding())
  expect(reader.poll()).toMatchObject([{kind:'tool',tool:'exec_command'}])
  expect(reader.poll()).toEqual([])
  const rows=backfillCurrentTurn(s.path,'codex',1e6,false,undefined,grant)
  expect(rows.slice(0,2)).toMatchObject([{boundary:true,body:'literal'},{boundary:false,body:'literal'}])
  s.append(event('task_complete'),event('task_started'),item(user(assessment)),shell('private'),event('task_complete'))
  Object.assign(grant,s.binding())
  expect(reader.poll()).toEqual([])
  expect(backfillCurrentTurn(s.path,'codex',1e6,false,undefined,grant)).toEqual([])
}))

test('dialog: a pinned service input outside 4 MiB hides private tools, not the same-turn Web steer or the next task',()=>lab(s=>{
  const grant=s.binding(),service=user(assessment),owner=user(assessment,client())
  s.proof(owner)
  const {generation,epoch,fileKey}=grant
  const claim={offset:grant.observedTo,client:service.client_id}
  const ledger={version:1,generation,epoch,fileKey,threadId,claims:[claim]}
  const file=join(grant.directory,'service-'+epoch+'.json')
  write(file,ledger)
  // A replay of the exact service input is not a steer. The last line
  // spans the whole default prime window, including the partial case.
  s.append(event('task_started'),item(service),item(service),{padding:'я'.repeat(2*1024*1024)})
  Object.assign(grant,s.binding())
  grant.observedTo--
  const reader=createRichReader(s.path,'codex',true,undefined,false,grant)!
  expect(reader.trace.id).toBeTruthy()
  expect(reader.position!()).toBeLessThan(grant.observedTo)
  s.append(shell('private'))
  Object.assign(grant,s.binding())
  expect(reader.poll()).toEqual([])
  const tail=()=>backfillCurrentTurn(s.path,'codex',4096,true,undefined,grant)
  expect(tail()).toEqual([])
  s.append(item(owner),shell('public'))
  Object.assign(grant,s.binding())
  const visible=reader.poll()
  expect(reader.trace.id).toBeUndefined()
  expect(visible.length).toBe(1)
  expect(tail().map(e=>e.kind)).toEqual(['tool'])
  expect(JSON.stringify(tail())).not.toContain('private')
  expect(JSON.stringify(tail())).toContain('public')
  // A new reader below the steer must not resurrect the earlier claim.
  s.append({padding:'x'.repeat(4200)},shell('after-steer'))
  Object.assign(grant,s.binding())
  expect(JSON.stringify(tail())).toContain('after-steer')
  s.append(event('task_complete'),event('task_started',{turn_id:uuid()}),shell('next'))
  Object.assign(grant,s.binding())
  expect(JSON.stringify(tail())).toContain('next')
  for(const bad of [{fileKey:'1:0'},{generation:uuid()},{epoch:uuid()},{threadId:uuid()},
                    {claims:[{...claim,client:owner.client_id}]},{claims:[{...claim,offset:-1}]}]){
    write(file,{...ledger,...bad})
    expect(tail()).toEqual([])
    expect(createRichReader(s.path,'codex',true,undefined,false,grant)).toBeNull()
  }
}))

test('dialog: after rollback a different embedded host is legacy, not the previous closed selection; exact older actions remain replayable',()=>lab(async s=>{
  const a=shell('managed')
  s.append(event('task_started'),a,event('task_complete'))
  const end={...s.b,endedAt:Date.now(),to:s.b.observedTo}
  s.persist([end],null)
  const serve=join(s.run,identity+'.serve.json')
  const spec={argv:['codex'],env:{PEER_IDENTITY:identity,PEER_RUNTIME:'codex'}}
  write(serve,spec)
  expect(await activeDialog(peer,s.home,s.env,s.rows)).toBeNull()
  writeFileSync(join(s.run,identity+'.pid'),'4 start4\n')
  expect(await activeDialog(peer,s.home,s.env,s.rows)).toBeNull()
  const rows=[...s.rows,{pid:4,parent:0,token:'start4'}]
  expect(await activeDialog(peer,s.home,s.env,rows)).toBeUndefined()
  const other=uuid(),path=join(s.dir,'rollout-'+other+'.jsonl')
  const cli={...s.meta,payload:{...s.meta.payload,id:other,session_id:other,source:'cli'}}
  const old={...shell('older'),timestamp:new Date(s.b.startedAt-2000).toISOString()},b=shell('embedded')
  writeFileSync(path,lines(cli,event('task_started'),old,b))
  const replay=(row:object,file:string)=>{
    const step:any=bindSource(file,'codex',row,nativeParser('codex')!(row))[0]
    return primary(s.env,peer,{step,runtime:'codex',sequence:[step],slot:0,owner:true},null,new AbortController().signal)
  }
  expect(await replay(a,s.path)).toMatchObject({source:'codex'})
  expect(await replay(b,path)).toMatchObject({source:'codex'})
  write(serve,{...spec,env:{...spec.env,IAPEER_CODEX_DIALOG:'1'}})
  expect(await activeDialog(peer,s.home,s.env,rows)).toBeNull()
  expect(await replay(old,path)).toMatchObject({source:'codex'})
  expect(await replay(b,path)).toMatchObject({unavailable:'missing'})
}))

test('dialog: supervised live stream, exact owner cause and later equal peer inputs, revoke the pin mid-task',()=>lab(async s=>{
  const children=[0,1,2].map(()=>spawn('/bin/cat',[],{stdio:['pipe','ignore','ignore']}))
  const closed=children.map(child=>once(child,'close'))
  const events:ActivityEvent[]=[],ledger:any[]=[]
  const engine=new ActivityEngine({env:s.env,listPeers:()=>[peer],onTurnComplete:r=>ledger.push(r)})
  try{
    const [host,owner,tui]=children.map(child=>({pid:child.pid!,token:execFileSync('/bin/ps',
      ['-o','lstart=','-p',String(child.pid)],{env:{LC_ALL:'C'},encoding:'utf8'}).trim()}))
    writeFileSync(join(s.run,identity+'.pid'),host.pid+' '+host.token)
    Object.assign(s.b,{hostToken:'host:'+host.pid+' '+host.token,ownerPid:owner.pid,ownerToken:owner.token,tuiPid:tui.pid,tuiToken:tui.token})
    const u=user(assessment,client())
    s.proof(u)
    // No pane, no subscriptions, task finished before the first pin.
    const first=uuid()
    s.append(event('task_started',{turn_id:first}),shell('cold'),event('task_complete',{turn_id:first}))
    engine.subscribeSummary(()=>{})
    const tick=()=>(engine as any).tick((engine as any).watchers.get(peer))
    for(let n=0;!ledger.length&&n<100;n++){await Bun.sleep(25);tick()}
    expect(ledger).toHaveLength(1)
    expect(ledger[0].steps[0].input).toContain('cold')
    s.append(event('task_started'),item(u),shell('before'))
    engine.subscribe(peer,e=>events.push(e))
    events.length=0
    for(let n=0;!events.length&&n<100;n++){await Bun.sleep(25);tick()}
    expect(events.filter(e=>e.kind==='tool')).toHaveLength(1)
    s.append(item(user(iap)),item(user(iap)),event('task_complete'))
    tick()
    expect(events.filter(e=>e.kind==='inbound')).toHaveLength(0)
    expect(events.filter(e=>e.kind==='inbound-step')).toHaveLength(2)
    expect(ledger).toHaveLength(2)
    expect(ledger[1].inbound).toBeUndefined()
    s.append(event('task_started'),item(user(iap)),shell('after'))
    tick()
    expect(events.filter(e=>e.kind==='inbound')).toHaveLength(1)
    s.append(shell('revoked'))
    s.persist([{...s.b,tuiToken:'stale'}])
    tick()
    expect(events.filter(e=>e.kind==='tool')).toHaveLength(2)
  }finally{
    engine.stop()
    for(const child of children)child.stdin.end()
    await Promise.all(closed)
  }
}),8000)

test('dialog: historical primary and limits use only granted byte ranges, never a gap or unobserved tail',()=>lab(async s=>{
  const a=shell('first'),gap=shell('gap'),b=shell('second'),tail=shell('tail')
  const u=user(assessment,client())
  s.proof(u)
  s.append(event('task_started'),item(u),a,event('task_complete'))
  const first={...s.b,endedAt:Date.now(),to:s.b.observedTo}
  appendFileSync(s.path,lines(event('task_started'),gap,event('task_complete')))
  const from=statSync(s.path).size
  const model=(name:string)=>({type:'turn_context',timestamp:new Date().toISOString(),payload:{turn_id,model:name,effort:'medium'}})
  const usage=(n:number)=>event('token_count',{info:{last_token_usage:{input_tokens:n},model_context_window:10000},
    rate_limits:{limit_id:'codex',primary:{window_minutes:300,used_percent:n,resets_at:Math.floor(Date.now()/1000)+1000}}})
  appendFileSync(s.path,lines(event('task_started'),item(u),b,model('selected'),usage(27),event('task_complete')))
  const to=statSync(s.path).size,second={...first,from,observedTo:to,to,epoch:uuid()}
  s.persist([first,second],null)
  appendFileSync(s.path,lines(event('task_started'),tail,model('foreign'),usage(99)))
  const range=readDialog(peer,s.home,s.env)!.intervals[1]
  expect(webInput(range,item(u).payload)).toBe('web')
  expect(await codexModel(s.path,s.home,s.b.startedAt,range)).toEqual({model:'selected',effort:'medium',contextUsed:27,contextWindow:10000})
  expect(codexSample(s.path,s.home,s.b.startedAt,range)).toMatchObject([{remaining:73}])
  for(const row of [a,b,gap,tail]){
    const step:any=bindSource(s.path,'codex',row,nativeParser('codex')!(row))[0]
    const result=await primary(s.env,peer,{step,runtime:'codex',sequence:[step],slot:0,owner:true},null,new AbortController().signal)
    if(row===a||row===b)expect(result).toMatchObject({source:'codex'})
    else expect(result).toMatchObject({unavailable:'missing'})
  }
}))

for(const queued of [false,true])test('dialog transport: approved pair → live and historical proof, GC and copy veto (queued='+queued+')',()=>lab(async s=>{
  const delivery=uuid(),files=['/not-public/one','/not-public/two']
  const rendered='<iap from="owner" runtime="telegram" ts="12:50:00">\n<attachments>'+files.join('\n')+
    '</attachments>\n<msg><![CDATA[ответь\n[iapeer taskId='+uuid()+']]]></msg>\n</iap>'
  const text=rendered+'\n[iapeer deliveryId='+delivery+']'
  const input=user(text),agent=uuid(),completed=item(input)
  const response={type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}}
  const answer=item({type:'AgentMessage',phase:'final_answer',content:[{type:'Text',text:'answer'}],id:agent})
  const base=s.b.observedTo
  s.append(event('task_started'))
  if(queued)s.append(completed)
  const inputOffset=s.b.observedTo
  s.append(response)
  if(!queued)s.append(completed)
  s.append(answer,event('task_complete'))
  const b=s.binding()
  const ref={rollout:s.path,rolloutKey:b.fileKey,rolloutId:threadId}
  mkdirSync(join(s.run,'acceptance'))
  const path=join(s.run,'acceptance',delivery+'.json')
  write(path,{id:delivery,status:'delivered',identity,home:join(s.home,'.codex'),cwd:s.home,
    token:'1 start1\n',message:text,snapshot:{...ref,offsets:[[s.path,base]],historyOffset:0,
      dialog:{identity,generation:b.generation,epoch:b.epoch,hostToken:b.hostToken}},
    codexInput:queued?ref:{...ref,inputOffset,turnId:turn_id}})
  const db=new Database(':memory:')
  const live=new IapRecovery(db,s.env)
  s.persist([{...s.b,to:s.b.observedTo,endedAt:Date.now()}],null)
  try{
    const events=createRichReader(s.path,'codex',false,undefined,false,b,undefined,live.witness)!.poll()
    const raw=events.find(e=>e.kind==='inbound-step')!
    expect(raw?.inputKey).toMatch(/^[a-f0-9]{64}$/)
    await live.waiting(raw.inputKey)
    const details=new ToolDetails(s.env,(peer,t,i,m)=>{
      const found=live.links.get(peer,t,i,m)
      if(found)return {at:found.at}
    })
    const event={...raw,peer,turnId:peer+':1',ts:completed.timestamp,seq:1}
    const result=details.event(event)
    expect(result).toMatchObject({body:'ответь',verifiedIap:true,attachments:['file','file']})
    expect(JSON.stringify(result)).not.toMatch(/not-public|inputKey|taskId|deliveryId/)
    expect(details.event({...event,inputKey:uuid()})).toMatchObject({legacyIap:true})
    const {inputKey,at,kind,boundary,...inbound}=raw
    const t:StoredTurn={peer,runtime:'codex',id:peer+':1',startedAt:Date.parse(completed.timestamp),
      afterId:0,endedAt:Date.now(),inbound,steps:[],durationMs:1,tokens:null}
    const history=new IapRecovery(db,s.env,(p,thread,turn,item,at,text)=>{
      if(p===peer&&thread===threadId&&turn===turn_id&&item===agent&&text==='answer'&&at===Date.parse(answer.timestamp))return 1
    })
    history.recover([t])
    await history.ready(peer)
    rmSync(path)
    const restart=new IapRecovery(db,s.env)
    expect(restart.links.get(peer,t.id,'cause',inbound)?.source).toMatchObject({delivery,attachments:files})
    expect(restart.links.get(peer,t.id,'cause',{...inbound,attachments:[...files].reverse()})).toBeUndefined()
  }finally{live.stop();db.close()}
}))

test('resumed supervised thread: a pinned cause and four queued steers survive live, cold attach, old work and GC',()=>lab(async s=>{
  const first={...s.b,epoch:uuid(),to:s.b.observedTo,endedAt:Date.now()}
  s.append(event('task_started',{turn_id:uuid()}))
  const second={...s.b,epoch:uuid(),from:first.to,to:s.b.observedTo,endedAt:Date.now()}
  s.b.from=second.to
  s.append(event('task_started'))
  mkdirSync(join(s.run,'acceptance'))
  const deliveries=[]
  const ref={rollout:s.path,rolloutKey:s.b.fileKey,rolloutId:threadId}
  for(let i=0;i<5;i++){
    const id=uuid(),from=i<3?'owner':'another',runtime=i<3?'telegram':'codex'
    const files=i<2?'<attachments>/not-public/'+i+'.jpg</attachments>\n':''
    const text='<iap from="'+from+'" runtime="'+runtime+'">\n'+files+'<msg>event '+i+'</msg>\n</iap>\n[iapeer deliveryId='+id+']'
    const u=user(text),offset=s.b.observedTo
    s.append({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}},item(u))
    write(join(s.run,'acceptance',id+'.json'),{id,status:'delivered',identity,home:join(s.home,'.codex'),cwd:s.home,
      token:'1 start1',message:text,snapshot:{...ref,offsets:[[s.path,offset]],historyOffset:0,
        dialog:{identity,generation:s.b.generation,epoch:s.b.epoch,hostToken:s.b.hostToken}},
      codexInput:i?ref:{...ref,inputOffset:offset,turnId:turn_id}})
    deliveries.push(id)
  }
  const agent=uuid()
  s.append(item({type:'AgentMessage',phase:'final_answer',content:[{type:'Text',text:'answer'}],id:agent}),event('task_complete'))
  const b=s.binding()
  const seal=(gap=false)=>s.persist([first,{...second,from:second.from+(gap?1:0)},
    {...s.b,to:s.b.observedTo,endedAt:Date.now()}],null)
  seal()
  const db=new Database(':memory:'),old=new Database(':memory:'),cold=new Database(':memory:')
  try{
    const live=new IapRecovery(db,s.env)
    const events=createRichReader(s.path,'codex',false,undefined,false,b,undefined,live.witness)!.poll()
    const received=events.filter(e=>e.kind==='inbound-step')
    expect(received.length).toBe(5)
    const keys=received.map(row=>row.inputKey!)
    await Promise.all(keys.map(k=>live.waiting(k)))
    expect(keys.every(k=>live.links.hasInput(k))).toBe(true)
    const legacy=received.map(({inputKey,boundary,kind,...s})=>s)
    const {at,...cause}=legacy[0]!
    const t:StoredTurn={peer,id:peer+':1',runtime:'codex',startedAt:at!,endedAt:Date.now(),
      afterId:0,inbound:cause,steps:legacy.slice(1).map(s=>({...s,kind:'inbound'})),tokens:null,durationMs:1}
    const recover=async()=>{
      const rr=new IapRecovery(old,s.env,(_p,_thread,_turn,id)=>id===agent?1:undefined)
      rr.recover([t])
      await rr.ready(peer)
      return rr.links
    }
    seal(true)
    const partial=await recover()
    expect(keys.map(k=>partial.hasInput(k))).toEqual([true,false,false,false,false])
    seal()
    const restored=await recover()
    expect(keys.every(k=>restored.hasInput(k))).toBe(true)
    const attach=new IapRecovery(cold,s.env)
    for(const k of keys.slice(2))attach.ensure(b,k)
    await Promise.all(keys.map(k=>attach.waiting(k)))
    expect(keys.map(k=>attach.links.hasInput(k))).toEqual([false,false,true,true,true])
    rmSync(join(s.run,'acceptance'),{recursive:true})
    const restart=new IapRecovery(old,s.env)
    expect(restart.links.needs(t)).toBe(false)
    expect(restart.links.get(peer,t.id,'cause',cause)?.source.delivery).toBe(deliveries[0])
    expect(t.steps.map((row,i)=>row.kind==='inbound'&&restart.links.get(peer,t.id,'h'+i,row)?.source.delivery)).toEqual(deliveries.slice(1))
    expect(restart.links.get(peer,t.id,'h0',legacy[1]!)?.source.attachments).toEqual(['/not-public/1.jpg'])
  }finally{db.close();old.close();cold.close()}
}))
