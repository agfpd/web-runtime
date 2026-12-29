import {afterEach,beforeEach,expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {appendFileSync,mkdtempSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {DialogInterval} from '../src/dialogBinding.ts'
import {QueuedInputs,readQueue,queuedPrefix,samePrefix} from '../src/iapQueue.ts'

let root:string
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),'iap-queue-'))})
afterEach(()=>rmSync(root,{recursive:true,force:true}))

// verifyIapInput checks the queued receipt separately. Stress the missing
// property here: uniqueness from byte zero, not merely since submission.
function fixture(){
  const thread=randomUUID(),turn=randomUUID(),id=randomUUID()
  const path=join(root,'rollout-'+thread+'.jsonl')
  const text='<iap from="probe" runtime="codex">\n<msg>да</msg>\n</iap>\n[iapeer deliveryId='+id+']'
  const row=(type:string,payload:object)=>({type,payload,timestamp:new Date().toISOString()})
  const event=(type:string,data={})=>row('event_msg',{thread_id:thread,turn_id:turn,type,...data})
  const meta=row('session_meta',{cwd:root,id:thread,session_id:thread,originator:'codex-tui',source:'vscode',thread_source:'user'})
  const start=event('task_started'),done=event('task_complete')
  const user=row('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]})
  const item=event('item_completed',{item:{type:'UserMessage',id:randomUUID(),client_id:randomUUID(),
    content:[{type:'text',text,text_elements:[]}]}})
  const mirror=event('user_message',{message:text})
  const layout=(rows:object[])=>{
    const bytes=rows.map(r=>JSON.stringify(r)+'\n')
    writeFileSync(path,bytes.join(''))
    const stat=statSync(path)
    const b:DialogInterval={peer:'probe',identity:'codex-probe',threadId:thread,cwd:root,path,
      generation:randomUUID(),epoch:randomUUID(),hostToken:'host:123 start',fileKey:stat.dev+':'+stat.ino,
      ownerPid:1,tuiPid:2,ownerToken:'o',tuiToken:'t',directory:root,startedAt:0,from:0,observedTo:stat.size}
    let at=0
    const lines=bytes.map(line=>{
      const offset=at
      at+=Buffer.byteLength(line)
      return {row:JSON.parse(line),offset,end:at}
    })
    const u=lines[rows.indexOf(user)],i=lines[rows.indexOf(item)]
    const check=async()=>!!(await readQueue(b))?.confirms(u,i,turn)
    const replay=()=>{
      const queue=new QueuedInputs(b)
      for(const line of lines)queue.observe(line.row,line.offset,line.end)
      return queue.confirms(u,i,turn)
    }
    return {b,lines,u,i,check,replay}
  }
  return {meta,start,user,item,mirror,done,event,row,turn,text,layout}
}

test('a late steer and its matching legacy mirror work in live and replay scans; the unwitnessed suffix is ignored',async()=>{
  const {meta,start,user,item,mirror,done,row,layout}=fixture()
  const long=row('response_item',{type:'reasoning',text:'я'.repeat(131072)})
  const {b,check,replay}=layout([meta,start,long,user,mirror,item,done])
  appendFileSync(b.path,JSON.stringify(user)+'\nnot a record')
  expect(replay()).toBe(true)
  expect(await check()).toBe(true)
  b.from=1
  expect(replay()).toBe(false)
  expect(await check()).toBe(false)
  const reversed=layout([meta,start,item,mirror,user,done])
  expect(reversed.replay()).toBe(true)
  expect(await reversed.check()).toBe(true)
})

test('any competing carrier vetoes the queue proof, even before the baseline or in a suppressed later turn',()=>{
  const {meta,start,user,item,done,event,layout,text}=fixture()
  const other=randomUUID()
  const prior=[event('task_started',{turn_id:other}),user,event('task_complete',{turn_id:other})]
  const later=[event('task_started',{turn_id:other}),event('user_message',{turn_id:other,message:text})]
  const web=event('item_completed',{item:{type:'UserMessage',client_id:'0d1a0000-0000-8000-8000-000000000000',
    id:randomUUID(),content:[{type:'text',text}]}})
  for(const rows of [
    [meta,...prior.map(r=>structuredClone(r)),start,user,item],
    [meta,start,user,item,done,...later],
    [meta,start,user,item,web],
    [meta,start,user,item,structuredClone(item)],
    [meta,start,user,item,event('user_message',{message:'other '+text})],
    [meta,start,user,item,event('user_message',{message:'other '+text.replace('deliveryId','del\riveryId')})],
    [meta,start,user,item,event('user_message',{message:text,thread_id:other})],
    [meta,start,user,item,done,start],
    [meta,start,user,meta,item],
    [meta,start,user,done,item],
    [meta,user,item],
    [meta,event('task_started',{thread_id:other}),user,item],
  ])expect(layout(rows).replay()).toBe(false)
})

test('only the original full records at the exact byte positions count; no positive cache across in-place changes',async()=>{
  const {meta,start,user,item,done,turn,layout}=fixture()
  const {b,u,i,lines,check}=layout([meta,start,user,item,done])
  const queue=new QueuedInputs(b)
  for(const line of lines.slice(0,-1))queue.observe(line.row,line.offset,line.end)
  expect(queue.confirms(u,i,turn)).toBe(false)
  const last=lines.at(-1)!
  queue.observe(last.row,last.offset,last.end)
  expect(queue.confirms(u,i,turn)).toBe(true)
  expect(queue.confirms({...u,offset:u.offset+1},i,turn)).toBe(false)
  expect(queue.confirms(u,{...i,end:i.end-1},turn)).toBe(false)
  expect(queue.confirms(u,i,randomUUID())).toBe(false)
  expect(await check()).toBe(true)
  b.observedTo--
  expect(await check()).toBe(false)
  b.observedTo++
  const changed=structuredClone(lines)
  changed[3].row.payload.item.id=randomUUID()
  writeFileSync(b.path,changed.map(x=>JSON.stringify(x.row)+'\n').join(''))
  expect(await check()).toBe(false)
  writeFileSync(b.path,lines.map(x=>JSON.stringify(x.row)+'\n').join(''))
  b.fileKey='1:1'
  expect(await check()).toBe(false)
})

test('resume grants are contiguous and negative only; an earlier delivery copy still vetoes queue proof',async()=>{
  const {meta,start,user,item,turn,layout,event}=fixture()
  for(const copy of [false,true]){
    const other=randomUUID()
    const before=[meta,event('task_started',{turn_id:other}),...(copy?[structuredClone(user)]:[]),
      event('task_complete',{turn_id:other})]
    const {b,u,i,lines}=layout([...before,start,user,item])
    const cut=lines[before.length].offset
    const prior={...b,epoch:randomUUID(),observedTo:cut,to:cut,endedAt:1}
    b.from=cut
    const chain=queuedPrefix(b,[prior,b])
    expect(chain).toEqual([prior])
    expect(samePrefix(chain!,[{...prior,generation:randomUUID()}])).toBe(false)
    expect(await readQueue(b)).toBeUndefined()
    expect((await readQueue(b,chain))?.confirms(u,i,turn)).toBe(!copy)
    for(const change of [{from:1},{to:cut-1,observedTo:cut-1},{to:undefined},{cwd:'elsewhere'},
      {peer:'other'},{path:'other'},{threadId:other},{directory:'other'},{fileKey:'3:4'}]){
      const bad={...prior,...change}
      expect(queuedPrefix(b,[bad,b])).toBeUndefined()
      expect(await readQueue(b,[bad])).toBeUndefined()
    }
    // No task or carrier from the prefix can be promoted, even when its
    // submission was unique. A new start must be inside the receiving epoch.
    const off=u.offset
    expect((await readQueue({...b,from:off},[{...prior,observedTo:off,to:off}]))?.confirms(u,i,turn)).toBe(false)
  }
})
