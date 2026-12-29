import {afterEach,beforeEach,expect,spyOn,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {chmodSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {InputPairs,verifyIapInput} from '../src/iapProof.ts'
import {createRichReader} from '../src/activity.ts'
import {confirmedInputs} from '../src/confirmedInputs.ts'
import {statSync} from 'node:fs'
import {dirname} from 'node:path'
import type {DialogInterval} from '../src/dialogBinding.ts'

let root:string
beforeEach(()=>{
  root=mkdtempSync(join(tmpdir(),'iap-proof-'))
  mkdirSync(join(root,'acceptance'))
})
afterEach(()=>rmSync(root,{recursive:true,force:true}))

function line(type:string,payload:any,offset:number){
  const row={type,payload,timestamp:new Date(1000+offset).toISOString()}
  return {row,offset,end:offset+Buffer.byteLength(JSON.stringify(row)+'\n')}
}

// Same double carrier as iapeer src/dialog/parity.test.ts. No rollout,
// session index, bindings.json or history.jsonl exists in this fixture.
function fixture(){
  const identity='codex-probe',peer='probe',home=join(root,'custom-home'),cwd=join(root,'cwd')
  const generation=randomUUID(),epoch=randomUUID(),threadId=randomUUID(),turn=randomUUID(),id=randomUUID()
  const hostToken='host:123 started',fileKey='12:34',path=join(home,'sessions','rollout-'+threadId+'.jsonl')
  const acceptance=join(root,'acceptance',id+'.json')
  const example='<iap from="example" runtime="codex"><msg>not this</msg></iap>'
  const rendered='<iap from="test" runtime="codex">\nReply via send_to_peer.\n<msg><![CDATA[да\n\n'+example+']]></msg>\n</iap>'
  const message='seed\n'+example+'\n\n'+rendered+'\n[iapeer deliveryId='+id+']'
  const pin={thread_id:threadId,turn_id:turn},base=250
  const start=line('event_msg',{type:'task_started',...pin},base)
  const user=line('response_item',{type:'message',role:'user',content:[{type:'input_text',text:message}]},start.end)
  const item={type:'UserMessage',id:randomUUID(),client_id:randomUUID(),content:[{type:'text',text:message,text_elements:[]}]}
  const completed=line('event_msg',{type:'item_completed',...pin,item},user.end)
  const b:DialogInterval={identity,peer,generation,epoch,threadId,path,fileKey,cwd,hostToken,
    ownerPid:2,ownerToken:'o',tuiPid:3,tuiToken:'t',directory:join(root,'dialog',identity),
    startedAt:0,from:100,observedTo:completed.end,to:completed.end,endedAt:6000}
  const rollout={rollout:path,rolloutId:threadId,rolloutKey:fileKey}
  const snapshot={...rollout,dialog:{identity,generation,epoch,hostToken},offsets:[[path,base]],historyOffset:0}
  const ref={...rollout,turnId:turn,inputOffset:user.offset}
  const r={identity,home,cwd,id,status:'delivered',token:hostToken.slice(5)+'\n',message,snapshot,codexInput:ref}
  const write=(changes:object={})=>writeFileSync(acceptance,JSON.stringify({...r,...changes}),{mode:0o600})
  const check=()=>verifyIapInput(b,user,completed,turn)
  const proof={deliveryId:id,rendered}
  write()
  return {b,start,user,completed,turn,acceptance,r,rollout,snapshot,ref,proof,write,check}
}

test('bounded proof scan joins both carriers in this turn, not a neighbour or a copied prompt',async()=>{
  const {b,start,user,completed,r,write}=fixture()
  b.from=start.offset
  mkdirSync(dirname(b.path),{recursive:true})
  const bytes=()=>Buffer.concat([Buffer.alloc(b.from,33),
    ...[start,user,completed].map(e=>Buffer.from(JSON.stringify(e.row)+'\n')),Buffer.from('not a record\n')])
  writeFileSync(b.path,bytes())
  const stat=statSync(b.path)
  b.fileKey=r.snapshot.rolloutKey=r.codexInput.rolloutKey=stat.dev+':'+stat.ino
  write()
  const scan=()=>confirmedInputs(b,()=>{})
  const result=await scan()
  expect(result.inputs).toHaveLength(1)
  expect(result.inputs[0]?.delivery).toBe(r.id)
  expect(result.inputs[0]?.inbound.from).toBe('test')
  expect(result.inputs[0]?.inbound.body).toContain('да')
  expect(result.inputs[0]?.inputKey).toMatch(/^[a-f0-9]{64}$/)
  write({status:'pending'})
  expect(await scan()).toEqual({pending:true,inputs:[]})
  write()
  start.row.payload.turn_id=randomUUID()
  writeFileSync(b.path,bytes())
  expect((await scan()).inputs).toHaveLength(0)
})

test('interleaved mid-turn deliveries in either order keep their own receipts across polls and on recovery',async()=>{
  const {b,start,user,completed,r,turn}=fixture()
  const carrier=()=>{
    const id=randomUUID(),text=r.message.replace(r.id,id)
    const u=structuredClone(user.row),c=structuredClone(completed.row)
    u.payload.content[0].text=c.payload.item.content[0].text=text
    c.payload.item.id=randomUUID()
    c.payload.item.client_id=randomUUID()
    return {id,text,u,c}
  }
  // Even identical envelopes have independent native deliveries. The
  // copied trailer on a different submission must not consume B's item.
  const a=carrier(),d=carrier(),c=carrier(),e=carrier()
  const copy=structuredClone(d.u)
  copy.payload.content[0].text='other seed\n\n'+d.text
  const meta=line('session_meta',{cwd:b.cwd,id:b.threadId,session_id:b.threadId,source:'vscode',
    originator:'codex-tui',thread_source:'user'},0).row
  const first=[meta,start.row,a.u,d.u,c.c,e.c,copy]
  const rows=[...first,d.c,e.u,c.u,a.c]
  const bytes=rows.map(x=>JSON.stringify(x)+'\n')
  const offset=(n:number)=>Buffer.byteLength(bytes.slice(0,n).join(''))
  mkdirSync(b.cwd)
  mkdirSync(dirname(b.path),{recursive:true})
  writeFileSync(b.path,bytes.join(''))
  const stat=statSync(b.path)
  b.from=0;b.observedTo=offset(first.length);delete b.to;delete b.endedAt
  b.fileKey=r.snapshot.rolloutKey=r.codexInput.rolloutKey=stat.dev+':'+stat.ino
  r.snapshot.offsets=[[b.path,offset(1)]]
  const expected=[a,d,c,e]
  for(const {id,text,u} of expected){
    const codexInput={...r.codexInput,inputOffset:offset(rows.indexOf(u))}
    writeFileSync(join(root,'acceptance',id+'.json'),JSON.stringify({...r,id,message:text,codexInput}),{mode:0o600})
  }
  const live=new Map<string,string>()
  const reader=createRichReader(b.path,'codex',false,undefined,false,b,undefined,(pin,u,i,t,key)=>{
    const proof=verifyIapInput(pin,u,i,t)
    if(proof&&typeof proof!=='string')live.set(proof.deliveryId,key)
  })!
  const events=reader.poll()
  expect(live.size).toBe(0)
  b.observedTo=stat.size
  events.push(...reader.poll())
  expect(events.filter(e=>e.kind==='inbound-step')).toHaveLength(4)
  expect([...live.keys()]).toEqual([d.id,e.id,c.id,a.id])
  const {inputs}=await confirmedInputs(b,()=>{})
  expect(inputs).toHaveLength(4)
  for(const {id,c} of expected)expect(inputs.find(i=>i.delivery===id)).toMatchObject({
    item:c.payload.item.id,inputKey:live.get(id),turn,
  })
})

test('a copied, suppressed or duplicate half cannot complete another input or cross a turn',()=>{
  const {b,user,completed,turn}=fixture()
  b.observedTo=1024*1024
  let count=0,pos=b.from
  const pairs=new InputPairs(b,()=>count++)
  const add=(row:any,key?:string)=>{
    const offset=pos
    pos+=Buffer.byteLength(JSON.stringify(row))+1
    pairs.observe(row,{offset,end:pos},key)
  }
  const web=structuredClone(completed.row)
  web.payload.item.client_id='0d1a0000-0000-8000-8000-000000000000'
  const continuation=structuredClone(user.row),service=structuredClone(completed.row)
  continuation.payload.content[0].text=service.payload.item.content[0].text=
    '[iapeer continuation v1 id='+randomUUID()+']\n\n'+user.row.payload.content[0].text
  pairs.reset(turn)
  add(user.row);add(web,'web');add(completed.row,'candidate')
  pairs.reset(turn)
  add(completed.row);add(user.row);add(completed.row,'candidate')
  pairs.reset(turn)
  add(continuation);add(service,'continuation')
  add(user.row);add(user.row);add(completed.row,'candidate')
  pairs.reset(turn)
  add(completed.row,'candidate');pairs.reset(randomUUID());add(user.row)
  expect(count).toBe(0)
  pairs.reset(turn)
  add(user.row);add(completed.row,'candidate')
  expect(count).toBe(1)
})

test('a stalled poll and an oversized gap expire unmatched carriers',()=>{
  const {b,user,completed,turn}=fixture()
  b.observedTo=8*1024*1024
  let count=0
  const pairs=new InputPairs(b,()=>count++)
  const clock=spyOn(performance,'now').mockReturnValue(1)
  try{
    pairs.reset(turn)
    pairs.observe(user.row,user)
    clock.mockReturnValue(60_001)
    pairs.observe(completed.row,completed,'late')
    pairs.reset(turn)
    pairs.observe(user.row,user)
    pairs.observe(completed.row,{offset:b.observedTo-1000,end:b.observedTo},'distant')
    expect(count).toBe(0)
  }finally{clock.mockRestore()}
})

test('verified pair returns the exact final envelope, never the seed or a quoted envelope',()=>{
  const {check,proof,user,b}=fixture()
  expect(check()).toEqual(proof)
  delete b.to;delete b.endedAt
  const c=user.row.payload.content[0]
  c.text=c.text.replaceAll('\n','\r\n')+'\n'
  expect(check()).toEqual(proof)
})

test('native carriers must both fit the same managed interval, turn, non-Web origin and full message',()=>{
  const {b,user,completed,turn}=fixture()
  const verify=(u=user,c=completed,t:string=turn)=>verifyIapInput(b,u,c,t)
  for(const u of [{...user,offset:b.from-1},{...user,end:completed.offset+1},{...user,offset:user.offset+1}])
    expect(verify(u)).toBeUndefined()
  expect(verify(user,{...completed,end:completed.end+1})).toBeUndefined()
  expect(verify(user,completed,randomUUID())).toBeUndefined()
  for(const changes of [{role:'assistant'},{type:'other'},{thread_id:randomUUID()},{turn_id:randomUUID()},
    {content:[...user.row.payload.content,{type:'input_text',text:'extra'}]}]){
    const u=structuredClone(user)
    Object.assign(u.row.payload,changes)
    expect(verify(u)).toBeUndefined()
  }
  for(const changes of [{thread_id:randomUUID()},{turn_id:randomUUID()},{type:'item_started'}]){
    const c=structuredClone(completed)
    Object.assign(c.row.payload,changes)
    expect(verify(user,c)).toBeUndefined()
  }
  for(const changes of [{id:''},{client_id:undefined},{client_id:'0d1a0000-0000-8000-8000-000000000000'},
    {type:'AgentMessage'},{content:[{type:'text',text:'not the same'}]}]){
    const c=structuredClone(completed)
    Object.assign(c.row.payload.item,changes)
    expect(verify(user,c)).toBeUndefined()
  }
})

test('a receipt for a different root, baseline, epoch, token, text or pinned input is never proof',()=>{
  const {r,b,user,write,check,snapshot:s,ref}=fixture()
  for(const change of [{identity:'codex-other'},{id:randomUUID()},{token:'other'},{cwd:root},{home:root},
    {message:r.message.replace('seed','other')},{message:r.message.replace('да','нет')},
    {message:r.message+'\n'},{resolution:null},{codexInput:undefined}]){
    write(change)
    expect(check()).toBeUndefined()
  }
  for(const change of [{rollout:'other'},{rolloutId:randomUUID()},{rolloutKey:'1:1'}]){
    write({snapshot:{...s,...change}})
    expect(check()).toBeUndefined()
    write({codexInput:{...ref,...change}})
    expect(check()).toBeUndefined()
  }
  for(const change of [{identity:'other'},{generation:randomUUID()},{epoch:randomUUID()},{hostToken:'other'}]){
    write({snapshot:{...s,dialog:{...s.dialog,...change}}})
    expect(check()).toBeUndefined()
  }
  for(const offsets of [[],[...s.offsets,...s.offsets],[['other',b.from]],[[b.path,b.from-1]],[[b.path,user.offset+1]],[[b.path,100.5]]]){
    write({snapshot:{...s,offsets}})
    expect(check()).toBeUndefined()
  }
  for(const change of [{inputOffset:user.offset+1},{turnId:randomUUID()},{inputOffset:undefined},{turnId:undefined}]){
    write({codexInput:{...ref,...change}})
    expect(check()).toBeUndefined()
  }
})

test('lazy first selection requires base zero, no earlier file pin, and the eventual pinned input',()=>{
  const {b,write,check,snapshot,proof}=fixture()
  write({snapshot:{...snapshot,offsets:[],rolloutKey:undefined}})
  expect(check()).toBeUndefined()
  b.from=0
  expect(check()).toEqual(proof)
  write({snapshot:{...snapshot,offsets:[]}})
  expect(check()).toBeUndefined()
})

test('matching text is not enough outside exact submission framing or inside service carriers',()=>{
  const {user,completed,r,write,check,proof}=fixture()
  const suffix=r.message.slice(r.message.indexOf(proof.rendered))
  for(const prefix of ['bad separator\n','[iapeer continuation v1 id='+randomUUID()+']\n\n',
    '[iapeer assessment v1 id='+randomUUID()+']\n\n','<iap from="bogus" runtime="codex">\n\n','']){
    const message=prefix+suffix
    user.row.payload.content[0].text=completed.row.payload.item.content[0].text=message
    write({message})
    expect(check()).toEqual(prefix?undefined:proof)
  }
})

test('pending and queued are signals only; missing, resolved or non-private acceptance fails closed',()=>{
  const {write,check,acceptance,rollout}=fixture()
  for(const status of ['sending','pending','unresolved']){
    write({status,codexInput:undefined})
    expect(check()).toBe('pending')
  }
  write({codexInput:rollout})
  expect(check()).toBe('unpinned')
  for(const status of ['failed','prepared','dismissed','rejected']){
    write({status})
    expect(check()).toBeUndefined()
  }
  write()
  writeFileSync(acceptance+'.resolved','{}')
  expect(check()).toBeUndefined()
  rmSync(acceptance+'.resolved')
  symlinkSync('missing',acceptance+'.resolved')
  expect(check()).toBeUndefined()
  rmSync(acceptance+'.resolved')
  chmodSync(acceptance,0o644)
  expect(check()).toBeUndefined()
  chmodSync(acceptance,0o600)
  renameSync(acceptance,acceptance+'.other')
  expect(check()).toBeUndefined()
  symlinkSync(acceptance+'.other',acceptance)
  expect(check()).toBeUndefined()
})
