import {expect,test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {PhotoStage} from '../src/photoStage.ts'

const html=readFileSync(new URL('../src/client.html',import.meta.url),'utf8')
function section(start:string,end:string){
  const a=html.indexOf(start),b=html.indexOf(end,a)
  if(a<0||b<=a)throw Error('missing '+start)
  return html.slice(a,b)
}
const receipts=section('function matches(m,p)','function repaintAttempt(')+
  section('function setVerdict(','// Visibility is not')+
  section('function checkingStatus(','// Dismiss affects only')
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))

// Execute the actual send/commit and read scheduling code with a virtual
// clock. Release individual responses independently of request order.
function fixture(files=false){
  let now=0,seq=0
  const timers=new Map<number,{at:number,run:()=>void}>()
  const clock={now:()=>now}
  function later(run:()=>void,delay:number){
    timers.set(++seq,{at:now+delay,run})
    return seq
  }
  const requests:{url:string,size?:number,answer:(response:any)=>void,fail:()=>void}[]=[]
  function fetchJson(url:string,opts:any){
    return new Promise((answer,fail)=>requests.push({url,size:opts.body?.size,answer,fail}))
  }
  const p={peer:'demo',chatId:crypto.randomUUID(),text:'test',status:'sending',files:files?1:0}
  const msg={peer:p.peer,chatId:p.chatId,id:7,dir:'out',text:p.text}
  const delivered={peer:p.peer,chatId:p.chatId,status:'delivered',messageId:7}
  const unknown={...delivered,status:'unknown',messageId:undefined}
  const api=new Function('p','fetchJson','performance','setTimeout','clearTimeout',String.raw`
    const state={pending:[p],meta:{sessionFamily:'a'},selected:'demo'},full=false,vault=null;
    const window={gateVerifiedFamily:'a',gateHealth(){}},document={hidden:false,querySelector:()=>null,getElementById:()=>({}),
      addEventListener(type,fn){this.visible=fn}};
    const navigator={onLine:true},location={origin:'https://fixture.invalid'};
    let receiptScope='a',readGeneration=0,generation=0,locked=false;
    const selected=(peer,visit)=>state.selected===peer&&generation===visit;
    const gateLocked=()=>locked,pausedTab=()=>false,allowed=()=>true,feature=()=>true;
    const pendingRow=()=>null,$=()=>({}),transportFailure=()=>'',healthLabel=()=>'';
    const closePending=()=>{},repaintAttempt=()=>{},seen=[];
    const appendLive=m=>{seen.push(m);state.pending=[]};
    ${receipts}
    const body=new FormData();body.set('peer',p.peer);
    submitAttempt(p,{method:'POST',headers:{},body});
    return {state,window,document,seen,appendLive,checkPending,suspend(){readGeneration++;locked=true},
      resume(){locked=false},switchVisit(){generation++},replace(){receiptScope='other'}};
  `)(p,fetchJson,clock,later,(id:number)=>timers.delete(id))
  async function advance(ms:number){
    const end=now+ms
    for(;;){
      const next=[...timers.entries()].sort((a,b)=>a[1].at-b[1].at)[0]
      if(!next||next[1].at>end)break
      timers.delete(next[0]);now=next[1].at;next[1].run()
      await flush()
    }
    now=end
  }
  const reply=async(i:number,body:object,status=200)=>{requests[i]!.answer({body,status});await flush()}
  const lose=async()=>{requests[0]!.fail();await flush()}
  const paths=()=>requests.map(r=>r.url.split('?')[0])
  return {p,msg,delivered,unknown,requests,api,advance,reply,lose,paths}
}
const send='/api/send',check='/api/send-status',history='/api/messages'

test('a delayed unknown cannot consume the last read; no duplicate POST or invented history row',async()=>{
  const s=fixture()
  await s.lose()
  await s.advance(5600)
  expect(s.paths()).toEqual([send,check])
  await s.reply(1,s.unknown)
  await s.advance(499)
  expect(s.paths()).toEqual([send,check])
  await s.advance(1)
  await s.reply(2,s.delivered)
  expect(s.paths()).toEqual([send,check,check,history])
  expect(s.requests[3]!.url).toBe('/api/messages?peer=demo&scope=sessions')
  await s.reply(3,{messages:[{...s.msg,id:88},s.msg]})
  expect(s.api.seen).toEqual([s.msg])
})

test('one early read on stall; response loss shares the open read; SSE wins',async()=>{
  const s=fixture()
  await s.advance(2199)
  expect(s.paths()).toEqual([send])
  await s.advance(1)
  expect(s.paths()).toEqual([send,check])
  await s.lose()
  await s.advance(6000)
  expect(s.paths()).toEqual([send,check])
  await s.reply(1,s.unknown)
  await s.advance(500)
  expect(s.paths()).toEqual([send,check,check])
  s.api.appendLive(s.msg)
  await s.reply(2,s.delivered)
  expect(s.api.seen).toEqual([s.msg])
  expect(s.paths()).toEqual([send,check,check])
})

test('upload parts have no early check; a hung commit gets exactly one, even on late HTTP success',async()=>{
  const s=fixture(true)
  for(let i=0;i<100&&!s.requests.length;i++)await Bun.sleep(1)
  await s.advance(8000)
  expect(s.paths()).toEqual(['/api/upload-part'])
  // Recreate the acknowledgement from the client's multipart size.
  await s.reply(0,{next:s.requests[0]!.size})
  await s.advance(2200)
  expect(s.paths()).toEqual(['/api/upload-part','/api/upload-commit',check])
  await s.reply(2,s.delivered)
  await s.reply(3,{messages:[s.msg]})
  await s.reply(1,{ok:true,message:s.msg})
  await s.advance(240000)
  expect(s.api.seen).toEqual([s.msg])
  expect(s.paths()).toEqual(['/api/upload-part','/api/upload-commit',check,history])
})

test('network loss allows a second check; denials and gone do not',async()=>{
  for(const status of [0,401,403,410]){
    const s=fixture()
    await s.lose()
    await s.reply(1,{},status)
    await s.advance(10000)
    expect(s.paths()).toEqual(status?[send,check]:[send,check,check])
    expect(s.p.status).toBe('unknown')
  }
})

test('early and deferred reads cannot cross suspension, a new visit, or a family mismatch',async()=>{
  for(const change of [(a:any)=>{a.suspend();a.resume()},(a:any)=>a.switchVisit(),
    (a:any)=>a.replace(),(a:any)=>{a.window.gateVerifiedFamily='b'}]){
    const early=fixture()
    change(early.api)
    await early.advance(10000)
    expect(early.paths()).toEqual([send])
    for(const late of ['accepted','unknown','history','timer']){
      const s=fixture()
      await s.lose()
      if(late==='history')await s.reply(1,s.delivered)
      if(late==='timer')await s.reply(1,s.unknown)
      change(s.api)
      if(late==='history')await s.reply(2,{messages:[s.msg]})
      else if(late!=='timer')await s.reply(1,late==='unknown'?s.unknown:s.delivered)
      await s.advance(10000)
      expect(s.paths()).toEqual(late==='history'?[send,check,history]:[send,check])
      expect(s.api.seen).toEqual([])
      if(late!=='history')expect(s.p.status).toBe('unknown')
    }
  }
})

test('loss after a valid return starts one fresh check for the current chat only',async()=>{
  for(const change of [(a:any)=>{a.suspend();a.resume()},(a:any)=>a.switchVisit()]){
    const s=fixture()
    change(s.api)
    s.api.checkPending()
    await s.advance(6500)
    expect(s.paths()).toEqual([send])
    await s.lose()
    await s.reply(1,s.delivered)
    await s.reply(2,{messages:[s.msg]})
    expect(s.paths()).toEqual([send,check,history])
    expect(s.api.seen).toEqual([s.msg])
  }
  const s=fixture()
  s.api.document.hidden=true
  await s.lose()
  expect(s.paths()).toEqual([send])
  s.api.document.hidden=false;s.api.document.visible()
  expect(s.paths()).toEqual([send,check])
  const stale=fixture()
  stale.api.replace()
  await stale.lose()
  expect(stale.paths()).toEqual([send])
})

test('real photo stage: three lost ACKs recover; repeats, rollback and total retries are bounded',async()=>{
  const size=524288
  const code=section('async function photoRequest(','// Keep image decoding')+
    section('async function uploadPhoto(','function checkPhotos()')
  for(const mode of ['progress','stuck','rollback','budget']){
    const stage=new PhotoStage()
    const bytes=Buffer.alloc((mode==='budget'?10:3)*size,17)
    bytes.set([255,216,255]) // routing signature only, as in photo-stage.test.ts
    const blob=new Blob([bytes],{type:'image/jpeg'})
    const job:any={peer:'demo',family:crypto.randomUUID(),blob,ctrl:new AbortController(),status:'loading'}
    const offsets:number[]=[],checks:number[]=[]
    const transport=async(path:string,opts:any)=>{
      if(offsets.length+checks.length>24)return new Response(null,{status:403})
      const origin='https://fixture.invalid',headers=new Headers(opts.headers)
      headers.set('origin',origin)
      headers.set('sec-fetch-site','same-origin')
      headers.set('content-length',String(opts.body.size??opts.body.length))
      const check=path==='/api/photo-check'
      if(!check){
        const offset=Number(headers.get('x-upload-offset'))
        offsets.push(offset)
        if(offset>0&&(mode==='stuck'||mode==='rollback'))return new Response(null,{status:503})
      }
      const res=await stage.part(new Request(origin+path,{...opts,headers}),check)
      if(check){
        checks.push(res.status)
        if(mode==='rollback')return new Response(null,{status:410})
      }else if(res.status===200&&(mode==='progress'||mode==='budget'))throw Error('lost ACK')
      return res
    }
    const delays:number[]=[]
    const timer=(fn:()=>void,ms:number)=>{
      if(ms<=800){delays.push(ms);queueMicrotask(fn)}
    }
    const upload=new Function('fetch','setTimeout',String.raw`
      const photoPaint=()=>{},currentPhoto=()=>true,photoAvailable=()=>true;
      ${code}
      return uploadPhoto
    `)(transport,timer)
    try{
      const result=await upload(blob,job).then(()=>job.status,()=> 'failed')
      if(mode==='progress'){
        expect(result).toBe('ready')
        expect(offsets).toEqual([0,size,2*size])
        expect(checks).toEqual([200,200,204])
        expect(delays).toEqual([400,400,400])
      }else{
        expect(result).toBe('failed')
        if(mode==='budget'){
          expect(checks).toHaveLength(8)
          expect(offsets).toHaveLength(9)
        }else{
          expect(delays).toEqual([400,800])
          expect(offsets).toEqual(mode==='stuck'?[0,size,size,size]:[0,size,0,size,0,size])
        }
      }
    }finally{stage.stop()}
  }
})
