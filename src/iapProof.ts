// Read-only subset of iapeer 0.4.195 codexProof / codexDelivery / codexTurn.
// No session discovery, history.jsonl, rollout rescans or receipt directory scans.
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync} from 'node:fs'
import {basename,isAbsolute,join,sep} from 'node:path'
import {NAME_RE} from './constants.ts'
import type {DialogInterval} from './dialogBinding.ts'
import {extractIapEnvelopes} from './envelope.ts'

type Line={row:any;offset:number;end:number}
export type InputWitness=(b:DialogInterval,user:Line,completed:Line,turnId:string,key:string)=>void
type Proof={deliveryId:string;rendered:string}|'pending'|'unpinned'|undefined
const uuid=(v:unknown):v is string=>typeof v==='string'&&v.length===36&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const offset=(n:number)=>Number.isSafeInteger(n)&&n>=0
const normalize=(s:string)=>s.replace(/\r/g,'').trim()
const maxReceipt=2*1024*1024

function receipt(path:string){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const s=fstatSync(fd)
    if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid?.()||(s.mode&0o077)||s.size>maxReceipt)return
    const buf=Buffer.allocUnsafe(s.size)
    if(readSync(fd,buf,0,s.size,0)!==s.size)return
    // A resolution can override the stored outcome. Even a broken symlink
    // or an unreadable marker is NOT proof of its absence.
    try{lstatSync(path+'.resolved');return}
    catch(e:any){if(e.code!=='ENOENT')return}
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf))
  }finally{closeSync(fd)}
}

function baseline(s:any,b:DialogInterval,inputOffset:number){
  const d=s?.dialog
  if(d?.identity!==b.identity||d.hostToken!==b.hostToken||d.generation!==b.generation||d.epoch!==b.epoch||
     s.rollout!==b.path||s.rolloutId!==b.threadId||!offset(s.historyOffset)||!Array.isArray(s.offsets))return false
  // Before the first paste the selected root may not yet exist. Its
  // eventual fileKey must still be pinned by the materialized input ref.
  if(!s.offsets.length)return b.from===0&&s.rolloutKey===undefined
  const [pair]=s.offsets
  return s.rolloutKey===b.fileKey&&s.offsets.length===1&&Array.isArray(pair)&&pair.length===2&&
    pair[0]===b.path&&offset(pair[1])&&b.from<=pair[1]&&pair[1]<=inputOffset
}

function envelope(message:string,id:string){
  const suffix='\n[iapeer deliveryId='+id+']'
  if(!message.endsWith(suffix))return
  const body=message.slice(0,-suffix.length)
  const rendered=extractIapEnvelopes(body).envelopes.at(-1)
  // composeFirstMessage: initial_prompt + two LFs, or just the envelope.
  // Never include the seed, even if an unclosed example in it swallowed
  // the actual opening tag. Nested examples in CDATA are legitimate.
  if(!rendered||body!==rendered&&!body.endsWith('\n\n'+rendered)||
     rendered.slice(1).replace(/<!\[CDATA\[[\s\S]*?\]\]>/g,'').includes('<iap '))return
  return rendered
}

/** The caller supplies a validated readDialog interval and a pair of native
 * lines from its pinned descriptor, with the enclosing task_started turn.
 * Offsets are bytes; end is exclusive, including the terminating LF. */
export function verifyIapInput(b:DialogInterval,user:Line,completed:Line,turnId:string,unique?:()=>boolean):Proof {
  try{
    if(![b.from,b.observedTo,user.offset,user.end,completed.offset,completed.end].every(offset)||
       b.to!=null&&b.to!==b.observedTo||b.from>user.offset||user.offset>=user.end||
       completed.offset<b.from||completed.offset>=completed.end||
       user.end>completed.offset&&completed.end>user.offset||Math.max(user.end,completed.end)>b.observedTo)return
    const u=user.row?.payload,p=completed.row?.payload,i=p?.item
    if(user.row?.type!=='response_item'||u?.type!=='message'||u.role!=='user'||
       u.thread_id!=null&&u.thread_id!==b.threadId||u.turn_id!=null&&u.turn_id!==turnId||
       completed.row?.type!=='event_msg'||p?.type!=='item_completed'||i?.type!=='UserMessage'||
       p.thread_id!==b.threadId||!uuid(turnId)||p.turn_id!==turnId||!uuid(i.id)||!uuid(i.client_id)||
       i.client_id.startsWith('0d1a')&&i.client_id[14]==='8')return
    if(!Array.isArray(u.content)||u.content.length!==1||u.content[0]?.type!=='input_text'||
       !Array.isArray(i.content)||i.content.length!==1||i.content[0]?.type!=='text')return
    const a=u.content[0].text,c=i.content[0].text
    if(typeof a!=='string'||typeof c!=='string'||a.length>maxReceipt||c.length>maxReceipt)return
    const text=normalize(a)
    const id=/<\/iap>\n\[iapeer deliveryId=([0-9a-f-]{36})\]$/.exec(text)?.[1]
    if(!uuid(id)||normalize(c)!==text||/^\[iapeer (?:assessment|continuation) v1 id=/.test(text))return

    // The trailer supplies a lookup key only, never authority.
    if(!NAME_RE.test(b.peer)||b.identity!=='codex-'+b.peer||basename(b.directory)!==b.identity||
       !uuid(b.generation)||!uuid(b.epoch)||!uuid(b.threadId)||!/^\d+:\d+$/.test(b.fileKey))return
    const r=receipt(join(b.directory,'..','..','acceptance',id+'.json'))
    if(r?.id!==id||r.resolution!==undefined||r.identity!==b.identity||typeof r.token!=='string'||
       !r.token.trim()||'host:'+r.token.trim()!==b.hostToken||r.cwd!==b.cwd||!isAbsolute(r.home)||
       !b.path.startsWith(join(r.home,'sessions')+sep)||!baseline(r.snapshot,b,Math.min(user.offset,completed.offset))||
       typeof r.message!=='string'||normalize(r.message)!==text)return
    const rendered=envelope(r.message,id)
    if(!rendered)return
    const ref=r.codexInput
    if(ref!==undefined&&(ref?.rollout!==b.path||ref.rolloutId!==b.threadId||ref.rolloutKey!==b.fileKey))return
    const queued=ref?.inputOffset===undefined&&ref?.turnId===undefined
    if(!queued&&(ref.inputOffset!==user.offset||ref.turnId!==turnId))return
    if(r.status==='sending'||r.status==='pending'||r.status==='unresolved')return 'pending'
    if(r.status!=='delivered'||!ref)return
    return queued&&!unique?.()?'unpinned':{deliveryId:id,rendered}
  }catch{return}
}

// A batch can contain all user records before their typed items (or the
// reverse), even across polls. Join on the entire normalized submission,
// not a position in the batch or a delivery ID copied into another text.
// This is candidate selection only. The witness still checks the receipt
// against both original lines and their physical offsets.
type Half={line:Line;key?:string}
type Waiting={start:number;expires:number;half?:Half}
const pairSpan=4*1024*1024
const pairAgeMs=30_000
const pairLimit=128

export class InputPairs {
  private pending=new Map<string,Waiting>()
  private end=0
  private turn?:string
  constructor(private dialog:DialogInterval,private emit:InputWitness){}
  reset(turn?:string){this.pending.clear();this.end=this.dialog.from;this.turn=turn}
  observe(row:any,pos:{offset:number;end:number}|undefined,key?:string){
    if(!this.turn)return
    const turn=this.turn
    if(!pos||!offset(pos.offset)||!offset(pos.end)||pos.offset<this.end||pos.end<=pos.offset||
       pos.end>this.dialog.observedTo)return this.reset(turn)
    this.end=pos.end
    // Offset order bounds total retained transcript bytes, not just the
    // number of messages. A stalled poll cannot pair stale halves later.
    const now=performance.now()
    for(const [text,entry] of this.pending){
      if(now<entry.expires&&pos.end-entry.start<=pairSpan)break
      this.pending.delete(text)
    }
    const p=row?.payload,i=p?.item
    const user=row?.type==='response_item'&&p?.type==='message'&&p.role==='user'
    if(!user&&!(row?.type==='event_msg'&&p?.type==='item_completed'&&i?.type==='UserMessage'))return
    const content=user?p.content:i.content,raw=content?.[0]?.text
    if(typeof raw!=='string'||raw.length>maxReceipt||pos.end-pos.offset>pairSpan)return
    const text=normalize(raw)
    if(!uuid(/<\/iap>\n\[iapeer deliveryId=([0-9a-f-]{36})\]$/.exec(text)?.[1])||
       /^\[iapeer (?:assessment|continuation) v1 id=/.test(text))return
    const valid=Array.isArray(content)&&content.length===1&&content[0].type===(user?'input_text':'text')&&
      (user?(p.thread_id==null||p.thread_id===this.dialog.threadId)&&(p.turn_id==null||p.turn_id===turn):
        !!key&&p.thread_id===this.dialog.threadId&&p.turn_id===turn&&uuid(i.id)&&uuid(i.client_id)&&
        !(i.client_id.startsWith('0d1a')&&i.client_id[14]==='8'))
    const prior=this.pending.get(text)
    const line={row,offset:pos.offset,end:pos.end}
    if(!prior){
      if(this.pending.size>=pairLimit)this.pending.delete(this.pending.keys().next().value!)
      this.pending.set(text,{start:pos.offset,expires:now+pairAgeMs,half:valid?{line,key:user?undefined:key}:undefined})
      return
    }
    // A duplicate half or an excluded carrier (including Web) makes this
    // one submission ambiguous. Never borrow a neighbour to resolve it.
    const half=prior.half
    if(!valid||!half||user===(half.key===undefined)){prior.half=undefined;return}
    this.pending.delete(text)
    if(user)this.emit(this.dialog,line,half.line,turn,half.key!)
    else this.emit(this.dialog,half.line,line,turn,key!)
  }
}
