import {test,expect} from 'bun:test'
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync,rmSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {newOpencodeReducer,bindSource,nativeParser,claudeProjectDirName} from '../src/activity.ts'
import {noteFleetSnapshot} from '../src/opencode.ts'
import {ToolDetails} from '../src/toolDetails.ts'
import {TurnStore} from '../src/history.ts'
import {primary,type Target} from '../src/primary.ts'

for(const runtime of ['codex','claude','opencode'])test('primary exact tool association: '+runtime, async()=>{
 const home=realpathSync(mkdtempSync(join(tmpdir(),'primary-')))
 const peer='ocpeer',cwd=home+'/echo',root=home+'/.iapeer'
 const sid='01000000-0000-4000-8000-000000000001'
 const oc=runtime==='opencode',codex=runtime==='codex'
 const dir=home+(oc?'/oc':codex?'/.codex/sessions/2026/12/16':'/.claude/projects/'+claudeProjectDirName(cwd))
 const file=join(dir,oc?'events.jsonl':(codex?'rollout-':'')+sid+'.jsonl')
 const ts=1800000000000, timestamp=new Date(ts).toISOString()
 const rows:any[]=[]
 try{
 mkdirSync(root);mkdirSync(dir,{recursive:true})
 writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers:[{personality:peer,cwd}]}))
 if(oc)noteFleetSnapshot({peers:[{personality:peer,runtimes:[{runtime,private_dir:dir}]}]})
 if(codex)rows.push({type:'session_meta',payload:{id:sid,cwd}},{type:'event_msg',payload:{type:'task_started',turn_id:'turn-demo'}})
 for(const i of [0,1,2]){
   const id='exec-'+i, command='printf demo', output=['RESULT_A','RESULT_B','PRIVATE_TOKEN'][i]!
   if(codex)rows.push({type:'event_msg',timestamp,payload:{type:'item_completed',thread_id:sid,turn_id:'turn-demo',item:{type:'CommandExecution',id,command:['/bin/sh','-c',command],aggregated_output:output,exit_code:i,status:i?'failed':'completed'}}})
   else if(oc)rows.push({schema:1,seq:i+1,time:ts,identity:'opencode-'+peer,launchID:'lch_test',sessionID:sid,type:'message.part.updated',properties:{sessionID:sid,part:{id:'p_'+i,messageID:'m_0',sessionID:sid,type:'tool',callID:id,tool:'bash',state:{input:{command},status:i?'error':'completed',output,error:output}}}})
   else rows.push({type:'assistant',timestamp,cwd,sessionId:sid,message:{content:[{type:'tool_use',name:'Bash',id,input:{command}}]}},
     {type:'user',timestamp,cwd,sessionId:sid,message:{content:[{type:'tool_result',tool_use_id:id,content:output,is_error:!!i}]}})
 }
 const body=rows.map(o=>JSON.stringify(o)+'\n').join('')
 writeFileSync(file,body)
 const reducer=newOpencodeReducer(),parse=nativeParser(runtime,undefined,undefined,sid)
 const events:any[]=rows.flatMap(o=>bindSource(file,runtime,o,parse?parse(o):reducer.reduce(o) as any))
 const sequence=events.filter(x=>x.kind==='tool')
 expect(sequence.length).toBe(3)
 for(const s of sequence){
  const r=events.find(e=>e.kind==='tool-result'&&e.callId===s.callId)
  if(r)Object.assign(s,{output:r.output,isError:r.isError})
 }
 const get=(slot:number,seq=sequence)=>primary({HOME:home},peer,{step:seq[slot],sequence:seq,slot,runtime} as Target,/PRIVATE_TOKEN/,new AbortController().signal)
 for(const slot of [0,1]){
  const result=await get(slot)
  expect(result).toMatchObject({source:runtime})
  if('source' in result){
   expect(result.input).toContain('printf demo')
   expect(result.output).toContain(slot?'RESULT_B':'RESULT_A')
   expect(!!result.isError).toBe(!!slot)
  }
 }
 const env={HOME:home,IAPEER_ROOT:root}
 const turnId=peer+':42', meta={peer,turnId,ts:timestamp}
 const ring=[{...meta,seq:1,kind:'turn-start',runtime},...events.map((e,i)=>({...e,...meta,seq:i+2}))]
 const opts:any={env,activity:{detailEvents:()=>ring}}
 let adapter=new ToolDetails(env)
 const mode=async()=>await (await adapter.handle(new Request('http://localhost/'),opts,true)).json() as any
 const post=async(q:any,toggle=false)=>{
  const body=JSON.stringify(q)
  const headers={'content-type':'application/json','x-owner':'1','sec-fetch-site':'same-origin',origin:'http://localhost',host:'localhost','x-iapeer-peer':peer,'content-length':String(body.length)}
  return adapter.handle(new Request('http://localhost/',{method:'POST',headers,body}),opts,toggle)
 }
 const live:any=adapter.event(ring.filter(e=>e.kind==='tool')[1])
 expect(JSON.stringify(live)).not.toMatch(/sourceHash|printf|RESULT_/)
 const off=await mode()
 const query={peer,turnId,detailId:live.detailId,revision:off.revision}
 expect((await post(query)).status).toBe(403)
 expect((await post({...off,enabled:true},true)).status).toBe(200)
 query.revision=(await mode()).revision
 expect(await (await post(query)).json()).toMatchObject({source:runtime,isError:true})
 const fileName=root+'/turns.jsonl'
 new TurnStore(fileName).append({id:turnId,peer,runtime,startedAt:42,endedAt:52,tokens:null,durationMs:10,afterId:1,steps:sequence})
 adapter=new ToolDetails(env)
 opts.turns=new TurnStore(fileName);opts.turns.load()
 const stored=opts.turns.getTurn(peer,turnId)
 const history:any=adapter.history(stored)
 expect(JSON.stringify(history)).not.toMatch(/sourceHash|printf|RESULT_/)
 expect((await post(query)).status).toBe(409)
 const enabled=await mode()
 const latest={peer,turnId,detailId:history.steps[1].detailId,revision:enabled.revision}
 expect(await (await post(latest)).json()).toMatchObject({source:runtime,isError:true})
 const flight=post(latest)
 await post({...enabled,enabled:false},true)
 expect((await flight).status).not.toBe(200)
 expect(await get(2)).toEqual({unavailable:'restricted'})
 const legacy=sequence.slice(0,2).map(({sourceHash,...s})=>s)
 expect(await get(1,legacy)).toMatchObject(codex?{unavailable:'missing'}:{source:runtime})
 writeFileSync(file,body.slice(0,-2))
 expect(await get(0)).toEqual({unavailable:'incomplete'})
 writeFileSync(file,body.replace('RESULT_A','CHANGED'))
 expect(await get(0)).toHaveProperty('unavailable')
 renameSync(file,file+'.1')
 writeFileSync(file,'')
 expect(await get(0)).toHaveProperty('unavailable')
 }finally{if(oc)noteFleetSnapshot({peers:[]});rmSync(home,{recursive:true,force:true})}
})

test('pre-upgrade helper envelope binds the entire ordered chain, not an exit label',async()=>{
 const home=realpathSync(mkdtempSync(join(tmpdir(),'legacy-')))
 const cwd=home+'/lab',root=home+'/.iapeer',dir=home+'/.codex/sessions'
 const sid='00000000-0000-4000-8000-000000000001'
 const timestamp='2026-12-16T12:00:00.000Z'
 const file=dir+'/rollout-'+sid+'.jsonl'
 const wrapper={type:'custom_tool_call',name:'exec',call_id:'wrapper',input:"await eval(load('example'))()"}
 const out={type:'custom_tool_call_output',call_id:'wrapper',output:'Script completed\nDistinctive synthetic result'}
 const rows=[
  {type:'session_meta',payload:{id:sid,cwd}},
  {type:'event_msg',payload:{type:'task_started',turn_id:'demo'}},
  {type:'response_item',timestamp,payload:wrapper},
  ...[1,2].map(n=>({type:'event_msg',timestamp,payload:{type:'item_completed',thread_id:sid,turn_id:'demo',item:{type:'CommandExecution',id:'exec-'+n,command:['/bin/sh','-c','echo '+n],aggregated_output:'step '+n,exit_code:0,status:'completed'}}})),
  {type:'response_item',timestamp,payload:out}
 ]
 const body=rows.map(x=>JSON.stringify(x)+'\n').join('')
 try{
 mkdirSync(root);mkdirSync(dir,{recursive:true})
 writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers:[{personality:'echo',cwd}]}))
 writeFileSync(file,body)
 const events=rows.flatMap(nativeParser('codex',undefined,undefined,sid)!)
 const sequence=events.filter(x=>x.kind==='tool')
 expect(sequence.length).toBe(3)
 Object.assign(sequence[0]!,{output:out.output})
 const get=(slot:number)=>primary({HOME:home},'echo',{step:sequence[slot],sequence,slot,runtime:'codex'} as Target,/PRIVATE/,new AbortController().signal)
 expect(await get(0)).toEqual({unavailable:'restricted'})
 expect(await get(1)).toMatchObject({output:'step 1\nExit 0'})
 expect(await get(2)).toMatchObject({output:'step 2\nExit 0'})
 const other=sid.slice(0,-1)+'2'
 writeFileSync(dir+'/rollout-'+other+'.jsonl',body.replaceAll(sid,other))
 expect(await get(2)).toEqual({unavailable:'ambiguous'})
 }finally{rmSync(home,{recursive:true,force:true})}
})

test('Codex FileChange is not its wrapper; replay exact changes only, never read the destination',async()=>{
 const home=realpathSync(mkdtempSync(join(tmpdir(),'patch-')))
 const dir=home+'/.codex/sessions',root=home+'/.iapeer',cwd=home+'/demo'
 const sid='01000000-0000-4000-8000-000000000001',file=dir+'/rollout-'+sid+'.jsonl'
 const timestamp='2026-12-21T06:45:00Z',id='call_Test17'
 const change=(id:string,status:string,changes:object)=>({type:'event_msg',timestamp,payload:{
   type:'item_completed',thread_id:sid,turn_id:'demo',item:{type:'FileChange',id,status,changes,stderr:'not a diff'}}})
 const rows=[
  {type:'session_meta',payload:{id:sid,cwd}},
  {type:'event_msg',payload:{type:'task_started',turn_id:'demo'}},
  {type:'response_item',timestamp,payload:{type:'function_call',name:'exec_command',call_id:id,arguments:'{"cmd":"echo demo"}'}},
  change(id,'completed',{'note.txt':{type:'update',unified_diff:'@@ -1 +1 @@\n-Первая\n+Вторая\n',move_path:'new.txt'},
    'demo.ts':{type:'add',content:'const price = 7\n'}}),
  {type:'response_item',timestamp,payload:{type:'function_call_output',call_id:id,output:'wrapper only'}},
  change('exec-2','failed',{'demo.ts':{type:'delete',content:'const price = 7\n'}}),
  change('exec-3','unknown',{'other.txt':{type:'add',content:'<b>text</b>'}}),
  change('exec-4','completed',{'safe':{type:'add',content:'a'.repeat(40000)},'.env':{type:'add',content:'private'}}),
  change('exec-5','completed',{'safe':{type:'add',content:'a'.repeat(40000)+'\npassword=private'}}),
 ]
 try{
  mkdirSync(root);mkdirSync(dir,{recursive:true})
  writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers:[{personality:'echo',cwd}]}))
  const body=rows.map(x=>JSON.stringify(x)+'\n').join('')
  writeFileSync(file,body)
  const parse=nativeParser('codex',undefined,undefined,sid)!
  const sequence=rows.flatMap(o=>bindSource(file,'codex',o,parse(o))).filter(x=>x.kind==='tool')
  const get=(slot:number)=>primary({HOME:home},'echo',{runtime:'codex',step:sequence[slot]!,slot,sequence},null,new AbortController().signal)
  expect(sequence.map(s=>s.outcome)).toEqual([undefined,'finished','failed','unknown','finished','finished'])
  expect(JSON.stringify(sequence)).not.toMatch(/Вторая|price|private/)
  expect(await get(0)).toMatchObject({output:'wrapper only'})
  expect(await get(1)).toMatchObject({source:'codex',input:'*** Update File: note.txt\n*** Move to: new.txt\n@@ -1 +1 @@\n-Первая\n+Вторая\n*** Add File: demo.ts\n+const price = 7\n'})
  expect(await get(2)).toMatchObject({isError:true,input:'*** Delete File: demo.ts\n-const price = 7\n'})
  expect(await get(3)).toMatchObject({input:'*** Add File: other.txt\n+<b>text</b>\n'})
  for(const slot of [4,5])expect(await get(slot)).toEqual({unavailable:'restricted'})
  writeFileSync(file,body.replace('Вторая','Подмена'))
  expect(await get(1)).toHaveProperty('unavailable')
 }finally{rmSync(home,{recursive:true,force:true})}
})
