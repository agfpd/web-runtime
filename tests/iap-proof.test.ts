import {afterEach,beforeEach,expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {chmodSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {verifyIapInput} from '../src/iapProof.ts'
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
