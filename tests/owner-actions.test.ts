import {test,expect} from 'bun:test'
import {createHash,createHmac,randomBytes} from 'node:crypto'
import {mkdtempSync,realpathSync,writeFileSync,mkdirSync,rmSync,chmodSync,symlinkSync,linkSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {OwnerActions} from '../src/ownerAction.ts'
import {ToolDetails} from '../src/toolDetails.ts'
import {ActivityEngine,newOpencodeReducer,bindSource,nativeParser,claudeProjectDirName} from '../src/activity.ts'
import {noteFleetSnapshot} from '../src/opencode.ts'

const key=randomBytes(32)
const mac=(body:string)=>createHmac('sha256',key).update(body).digest('hex')
const hash=(body:string)=>createHash('sha256').update(body).digest('hex')
function sign(body:string,ts=Math.floor(Date.now()/1000)){
  const n=randomBytes(16).toString('hex')
  return ['v1',ts,n,mac(['v1',ts,n,hash(body)].join('\n'))].join('.')
}
const temporary=()=>realpathSync(mkdtempSync(join(tmpdir(),'owner-actions-')))
test('private installation key, signed exact bytes, deadline, one use and revocation',()=>{
  const root=temporary(),file=root+'/key',action=new OwnerActions(file)
  try{
    const proof=sign('body')
    expect(action.verify(proof,'body')).toBeUndefined()
    writeFileSync(file,key.toString('hex'),{mode:0o600})
    symlinkSync(file,root+'/alias')
    expect(new OwnerActions(root+'/alias').enabled).toBeFalse()
    chmodSync(root,0o755);expect(action.enabled).toBeFalse();chmodSync(root,0o700)
    chmodSync(file,0o640);expect(action.enabled).toBeFalse();chmodSync(file,0o600)
    linkSync(file,root+'/link');expect(action.enabled).toBeFalse();unlinkSync(root+'/link')
    expect(action.verify(sign('body',1_700_000_000),'body')).toBeUndefined()
    expect(action.verify(proof,'body ')).toBeUndefined()
    const reply=action.verify(proof,'body')!
    expect(action.verify(proof,'body')).toBeUndefined()
    unlinkSync(file)
    expect(reply({}).status).toBe(403)
  }finally{rmSync(root,{recursive:true,force:true})}
})

for(const runtime of ['codex','claude','opencode'])test('signed '+runtime+' nested tool: exact input and long error, no adjacent blocks',async()=>{
 const home=temporary(),root=home+'/.iapeer',peer='example',cwd=home+'/work'
 try{
  const oc=runtime==='opencode',codex=runtime==='codex'
  const sid='01000000-0000-4000-8000-000000000051',id='c1'
  const dir=home+(oc?'/oc':codex?'/.codex/sessions':'/.claude/projects/'+claudeProjectDirName(cwd))
  const file=join(dir,oc?'events.jsonl':(codex?'rollout-':'')+sid+'.jsonl')
  const secret='password=MARKER',name='external future',error='x'.repeat(90000)+'TAIL_51'
  const input={command:'cat .env',nested:[{secret}]}
  const ts=1800000000000,timestamp=new Date(ts).toISOString()
  const meta={timestamp,cwd,sessionId:sid}
  const rows=codex?[
    {type:'session_meta',payload:{id:sid,cwd,instructions:'HIDDEN'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'demo'}},
    {type:'response_item',payload:{type:'reasoning',summary:'HIDDEN'}},
    {type:'response_item',payload:{type:'function_call',namespace:'mcp__demo',name,arguments:JSON.stringify(input),call_id:id}},
    {type:'response_item',payload:{type:'function_call_output',call_id:id,output:[{type:'input_text',text:error}]}}
  ]:oc?['running','error'].map((status,i)=>({schema:1,seq:i+1,time:ts+i,identity:'opencode-'+peer,launchID:'lch_run',sessionID:sid,
    type:'message.part.updated',properties:{sessionID:sid,ignored:'HIDDEN',part:{id:'p1',messageID:'m1',sessionID:sid,type:'tool',
    callID:id,tool:name,state:{status,input,...(i?{error,metadata:{more:'DATA'}}:{})}}}})):[
    {...meta,type:'assistant',message:{content:[{type:'thinking',thinking:'HIDDEN'},{type:'tool_use',name,id,input}]}},
    {...meta,type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:[{type:'text',text:error}],is_error:true},{type:'text',text:'HIDDEN'}]}}
  ]
  mkdirSync(dir,{recursive:true});mkdirSync(root)
  writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers:[{personality:peer,cwd}]}))
  if(oc)noteFleetSnapshot({peers:[{personality:peer,runtimes:[{runtime,private_dir:dir}]}]})
  const text=rows.map(r=>JSON.stringify(r)+'\n').join('')
  writeFileSync(file,text)
  const env={HOME:home,IAPEER_ROOT:root,IAPEER_OWNER_ACTION_KEY_FILE:home+'/key'}
  writeFileSync(home+'/key',key.toString('hex'),{mode:0o600})
  mkdirSync(root+'/runtimes/web/history',{recursive:true})
  writeFileSync(root+'/runtimes/web/history/tool-mode','detailed\n')
  const parse=nativeParser(runtime,undefined,undefined,sid),reduce=newOpencodeReducer()
  const watcher={turnSteps:[],steps:0,turnByCall:new Map()}
  for(const o of rows)for(const e of bindSource(file,runtime,o,parse?parse(o):reduce.reduce(o) as any))
    (ActivityEngine.prototype as any).absorbStep(watcher,e)
  const turn:any={id:peer+':42',peer,runtime,steps:watcher.turnSteps}
  const details=new ToolDetails(env),opts:any={turns:{getTurn:()=>turn}}
  const history:any=details.history(turn)
  expect(history.steps).toHaveLength(1)
  expect(history.steps[0].tool).toBe('Tool')
  expect(JSON.stringify(history)).not.toMatch(/MARKER|TAIL_51|HIDDEN|sourceHash|resultHash/)
  const {revision}=await (await details.handle(new Request('http://localhost/api/detail-mode'),opts,true)).json() as any
  const body=JSON.stringify({revision,peer,turnId:turn.id,detailId:history.steps[0].detailId})
  const post=(proof?:string)=>details.handle(new Request('http://localhost/api/tool-detail',{method:'POST',body,
    headers:{'Content-Type':'application/json','X-Owner':'1','sec-fetch-site':'same-origin',origin:'http://localhost',host:'localhost',
      'X-Iapeer-Peer':peer,'content-length':String(body.length),...(proof?{'X-Owner-Action':proof}:{})}}),opts,false)
  expect((await post()).status).toBe(404)
  expect((await post(sign(body+' '))).status).toBe(403)
  const proof=sign(body),response=await post(proof),data=await response.text(),nonce=proof.split('.')[2]!
  expect(response.headers.get('x-owner-action')).toBe('v1.'+nonce+'.'+mac(['response-v1',nonce,'',hash(data)].join('\n')))
  expect(response.headers.get('cache-control')).toContain('no-store')
  expect(data).not.toContain('HIDDEN')
  const decoded=JSON.parse(data)
  expect(decoded.input).toContain(name)
  expect(decoded.input).toContain(secret)
  expect(decoded.output).toContain(error)
  if(!codex)expect(decoded.isError).toBeTrue()
  expect((await post(proof)).status).toBe(403)
  writeFileSync(file,text.replace('TAIL_51','REPLACED'))
  expect(await (await post(sign(body))).json()).toHaveProperty('unavailable')
 }finally{rmSync(home,{recursive:true,force:true})}
})

test('IAP bodies: signed only, both directions, scoped to step and mode; no wrapper, files or receipt',async()=>{
  const root=temporary(),peer='echo',turnId='echo:17',runtime='codex'
  try{
    const env={IAPEER_ROOT:root,IAPEER_OWNER_ACTION_KEY_FILE:root+'/key'}
    const dir=root+'/runtimes/web/history'
    mkdirSync(dir,{recursive:true});writeFileSync(dir+'/tool-mode','detailed\n')
    const details=new ToolDetails(env)
    const incoming={from:'alpha',fromRuntime:'codex',body:'password=CAUSE\n[iapeer taskId=00000000-0000-0000-0000-000000000001]',attachments:['PRIVATE_PATH']}
    const mid={...incoming,body:'password=MID',kind:'inbound'}
    const out={tool:'IAP',outbound:true,outcome:'accepted',label:'alpha · codex',input:'password=OUT'+'ю'.repeat(15000),output:'PRIVATE_RESULT'}
    const t:any={peer,id:turnId,runtime,inbound:incoming,steps:[out,mid,{...out,input:undefined},{...mid,bodyTruncated:true}]}
    expect(details.history(t).inbound).not.toHaveProperty('messageId')
    writeFileSync(root+'/key',key.toString('hex'),{mode:0o600})
    const mode:any=await (await details.handle(new Request('http://localhost/api/detail-mode'),{} as any,true)).json()
    const ring:any[]=[{kind:'turn-start',runtime},{...incoming,kind:'inbound'},{...out,kind:'tool'},{...mid,kind:'inbound-step'}]
      .map((e,i)=>({...e,peer,turnId,seq:i+1}))
    const opts:any={turns:{getTurn:()=>t},activity:{detailEvents:()=>ring}}
    const h:any=details.history(t),events:any[]=ring.map(e=>details.event(e))
    expect(JSON.stringify([h,events])).not.toMatch(/CAUSE|MID|OUT|PRIVATE/)
    expect(h.steps[0].messageId).not.toBe(h.steps[0].detailId)
    const post=(detailId:string,signed=true,turn=turnId)=>{
      const body=JSON.stringify({peer,turnId:turn,detailId,revision:mode.revision})
      return details.handle(new Request('http://localhost/api/tool-detail',{method:'POST',body,headers:{
        'Content-Type':'application/json','X-Owner':'1','sec-fetch-site':'same-origin',origin:'http://localhost',host:'localhost',
        'X-Iapeer-Peer':peer,'content-length':String(body.length),...(signed?{'X-Owner-Action':sign(body)}:{})}}),opts,false)
    }
    for(const list of [[h.inbound,...h.steps.slice(0,2)],events.slice(1)]){
      for(const [i,s] of list.entries()){
        const id=s.messageId
        expect(id).toMatch(/^[a-f0-9]{32}$/)
        expect((await post(id,false)).status).toBe(404)
        const r=await post(id)
        expect(r.headers.get('x-owner-recipient')).toBe('alpha')
        expect(r.headers.get('cache-control')).toContain('no-store')
        expect(await r.json()).toEqual({peer,turnId,detailId:id,revision:mode.revision,tool:'IAP',source:runtime,...(i===1?{verifiedIap:true}:{}),input:['password=CAUSE',out.input,mid.body][i]})
      }
    }
    expect(await (await post(h.steps[2].messageId)).json()).toMatchObject({unavailable:'missing'})
    expect(await (await post(h.steps[3].messageId)).json()).toMatchObject({unavailable:'incomplete'})
    expect((await post(h.steps[0].messageId,true,'echo:18')).status).toBe(404)
    t.steps[0]={...out,input:'changed'}
    expect((await post(h.steps[0].messageId)).status).toBe(404)
    writeFileSync(dir+'/tool-mode','standard\n')
    expect((await post(h.inbound.messageId)).status).toBe(403)
  }finally{rmSync(root,{recursive:true,force:true})}
})

import {historicalNames} from '../src/primary.ts'
test('legacy native action gaps: only source-bound additions, signed titles != details, no JS inference',async()=>{
 const home=temporary(),root=home+'/.iapeer',peer='echo',cwd=home+'/work',turnId='echo:1'
 try{
  const sid='01000000-0000-4000-8000-000000000054',dir=home+'/.codex/sessions'
  const file=dir+'/rollout-'+sid+'.jsonl'
  const item=(id:string,type:string,data:object={})=>({type:'event_msg',payload:{type:'item_completed',thread_id:sid,turn_id:'t',item:{type,id,...data}}})
  const direct=(call_id:string,name='exec')=>({type:'response_item',payload:{type:'custom_tool_call',name,input:'UNSEEN web.search()',call_id}})
  const web=item('exec-w','Extension',{kind:'web.search',query:'UNSEEN',action:{type:'findInPage',url:'https://example.org/q?token=URL_MARK#x',pattern:'UNSEEN'},results:[{snippet:'RESULT'}],instructions:'HIDDEN'})
  const rows=[{type:'session_meta',payload:{id:sid,cwd}},{type:'event_msg',payload:{type:'task_started',turn_id:'t'}},
   direct('a'),web,web,item('exec-x','ImageView',{path:'/UNSEEN'}),
   item('exec-y','NewOperation',{input:'UNSEEN',output:'RESULT',status:'failed',metadata:{instructions:'HIDDEN'}}),
   item('exec-z','Extension',{kind:'future.do',arguments:{query:'UNSEEN'},results:['RESULT']}),
   item('exec-c','McpToolCall',{server:'cua_repl',tool:'js',arguments:{title:'TITLE',code:'UNSEEN'},status:'completed'}),
   item('exec-internal','Reasoning',{input:'HIDDEN'}),item('exec-proto','Extension',{kind:'internal.trace',result:'HIDDEN'}),
   direct('b','sleep'),item('b','Extension',{kind:'clock.sleep',durationMs:123})]
  mkdirSync(dir,{recursive:true});mkdirSync(root+'/runtimes/web/history',{recursive:true})
  writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers:[{personality:peer,cwd}]}))
  writeFileSync(file,rows.map(o=>JSON.stringify(o)).join('\n')+'\n')
  const env={HOME:home,IAPEER_ROOT:root,IAPEER_OWNER_ACTION_KEY_FILE:home+'/key'}
  writeFileSync(home+'/key',key.toString('hex'),{mode:0o600})
  writeFileSync(root+'/runtimes/web/history/tool-mode','detailed\n')
  const parse=nativeParser('codex')!,d=new ToolDetails(env)
  const events=rows.flatMap(o=>bindSource(file,'codex',o,parse(o))).filter(e=>e.kind==='tool')
  const live=events.map((e,i)=>d.event({...e,peer,turnId,seq:i,ts:'now'} as any))
  const old=events.filter(e=>e.tool!=='Action'&&e.tool!=='Web').map(({sourceHash,tool,outcome})=>({sourceHash,tool,outcome}))
  const t:any={peer,id:turnId,runtime:'codex',steps:old,mcpIndexed:true}
  const names=await historicalNames(env,peer,[t],new AbortController().signal)
  const saved=d.history(t,names).steps as any[]
  for(const a of [live,saved]){
    expect(a.map((s:any)=>s.webAction||s.actionName||s.tool)).toEqual(['exec','findInPage','ImageView','NewOperation','future.do','MCP','sleep'])
    expect(JSON.stringify(a)).not.toMatch(/HIDDEN|UNSEEN|RESULT|TITLE|example.org|sourceHash/)
  }
  expect(t.steps.length).toBe(3)
  expect(d.history({...t,steps:old.slice(1)},names).steps).toHaveLength(2)
  const opts:any={turns:{getTurn:()=>t}}
  const {revision}=await (await d.handle(new Request('http://localhost/api/detail-mode'),opts,true)).json() as any
  const post=async(detailId:string,signed=true)=>{
    const body=JSON.stringify({peer,turnId,detailId,revision})
    return d.handle(new Request('http://localhost/api/tool-detail',{method:'POST',body,
      headers:{'Content-Type':'application/json','X-Owner':'1','sec-fetch-site':'same-origin',origin:'http://localhost',host:'localhost',
       'X-Iapeer-Peer':peer,'content-length':String(body.length),...(signed?{'X-Owner-Action':sign(body)}:{})}}),opts,false)
  }
  for(const id of [saved[1].detailId,saved[1].webTitleId])expect((await post(id,false)).status).toBe(404)
  expect(saved[1].detailId).not.toBe(saved[1].webTitleId)
  const title=await (await post(saved[1].webTitleId)).json() as any
  expect(title.input).toBe('example.org · UNSEEN')
  const full=await (await post(saved[1].detailId)).json() as any
  expect(JSON.parse(full.input).action).toEqual({type:'findInPage',url:'https://example.org/q?token=URL_MARK#x',pattern:'UNSEEN'})
  expect(title.output).toBeUndefined()
  expect((await (await post(saved[5].webTitleId)).json() as any).input).toBe('TITLE')
  for(const [i,marker] of [[1,'RESULT'],[2,'/UNSEEN'],[3,'RESULT'],[4,'RESULT'],[6,'durationMs']] as const){
    const detail=await (await post(saved[i].detailId)).text()
    expect(detail).toContain(marker)
    expect(detail).not.toContain('HIDDEN')
  }
  unlinkSync(file)
  expect(await (await post(saved[1].webTitleId)).text()).not.toContain('UNSEEN')
 }finally{rmSync(home,{recursive:true,force:true})}
})

test('future action envelopes, not protocol, are visible across runtimes',()=>{
 const c=nativeParser('claude')!
 const blocks=['server_tool_use','future_tool_use','thinking','internal_tool_use'].map(type=>({type,id:type,name:'probe',input:{}}))
 expect(c({type:'assistant',message:{content:blocks}}).filter(e=>e.kind==='tool')).toHaveLength(2)
 const oc=newOpencodeReducer()
 let seq=0
 const row=(type:string,properties:any)=>oc.visible({type,properties,seq:++seq,schema:1,sessionID:'sid'})
 expect(row('permission.asked',{id:'x'})).toEqual([])
 expect(row('session.error',{error:{message:'HIDDEN'}})).toEqual([])
 expect(row('session.compacted',{})).toEqual([])
 const part={id:'part',type:'future-action',messageID:'m',callID:'c',tool:'probe',state:{status:'error'}}
 expect(row('message.part.updated',{part})).toMatchObject([{kind:'tool',actionName:'probe'},{kind:'tool-result',isError:true}])
 expect(row('message.part.updated',{part})).toEqual([])
 expect(row('message.part.updated',{part:{...part,id:'2',type:'internal-tool'}})).toEqual([])
 const parse=nativeParser('codex')!
 for(const type of ['future_call','reasoning_call','protocol_call']){
  expect(parse({type:'response_item',payload:{type,call_id:'a'}})).toHaveLength(type==='future_call'?1:0)
 }
})

import {webTitle} from '../src/external.ts'
test('Web caption: bound the site, retain the search, never fall back to raw URL',()=>{
 const url='https://user:pw@'+'sub.'.repeat(40)+'example.org/a?q=UNSEEN#hidden'
 const pattern='찾기 '.repeat(300)+'END'
 const title=webTitle({action:{type:'findInPage',url,pattern}})!
 expect(title.split(' · ')[0]!.length).toBeLessThanOrEqual(32)
 expect(title).toContain('…')
 expect(title.endsWith(pattern)).toBe(true)
 expect(title).not.toMatch(/pw|UNSEEN|hidden/)
 expect(webTitle({query:'https://example.org/a?q=UNSEEN'})).toBe('example.org')
 expect(webTitle({action:{type:'search',queries:['first','second']}})).toBe('first · second')
})
