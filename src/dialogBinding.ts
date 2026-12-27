// Read-only supervisor contract. A native thread, a cwd or even an open
// descriptor is not sufficient: app-server can own several roots at once.
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,readSync,realpathSync,type Stats} from 'node:fs'
import {createHash} from 'node:crypto'
import {basename,isAbsolute,join,sep} from 'node:path'
import {resolveIapeerRoot} from './manifest.ts'
import {NAME_RE} from './constants.ts'
import {codexSessions,rolloutId,sessionHead} from './sessionHead.ts'
import {processes,small} from './supervised.ts'

type Interval={
  generation:string;epoch:string;identity:string;peer:string;cwd:string;threadId:string;path:string
  hostToken:string;ownerPid:number;ownerToken:string;tuiPid:number;tuiToken:string
  startedAt:number;from:number;fileKey:string;endedAt?:number;to?:number;observedTo:number
}
export type DialogInterval=Interval&{directory:string}
type Ledger={active:DialogInterval|null;intervals:DialogInterval[];managed:Set<string>;legacyHost?:string;first?:number}
type Rows=Awaited<ReturnType<typeof processes>>
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const nonempty=(v:any)=>typeof v==='string'&&v.length>0
const offset=(n:any)=>Number.isSafeInteger(n)&&n>=0
function json(path:string,max:number,priv=false){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const st=fstatSync(fd)
    if(!st.isFile()||st.nlink!==1||st.size>max||st.uid!==process.getuid?.()||
       (st.mode&(priv?0o077:0o022)))throw Error()
    return JSON.parse(readFileSync(fd,'utf8'))
  }finally{closeSync(fd)}
}

export function dialogFile(b:DialogInterval,st:Stats){
  return st.isFile()&&st.nlink===1&&b.fileKey===st.dev+':'+st.ino&&st.size>=b.observedTo
}
export const dialogEnd=(b:DialogInterval|undefined,size:number)=>Math.min(size,b?.to??b?.observedTo??size)

// An activity tail can start *inside* an assessment after the live fence
// has gone away. Match the core's service origin on this pinned descriptor.
// The claim precedes submission; it is NOT evidence of an input by itself.
// Return the actual UserMessage to prime the parser, never a fabricated
// boundary, a command, or a row to be emitted in the chat.
export function serviceInputBefore(b:DialogInterval,fd:number,start:number):unknown {
  if(start<=b.from)return
  if(!uuid.test(b.epoch)||start>b.observedTo)throw Error('invalid service interval')
  let record
  try{record=json(join(b.directory,'service-'+b.epoch+'.json'),4*1024*1024)}
  catch(e:any){if(e.code==='ENOENT')return;throw e}
  if(record?.version!==1||record.generation!==b.generation||record.epoch!==b.epoch||
     record.threadId!==b.threadId||record.fileKey!==b.fileKey||!Array.isArray(record.claims))
    throw Error('invalid service ledger')
  let previous=b.from,claim:{client:string;offset:number}|undefined
  for(const c of record.claims){
    if(!offset(c?.offset)||c.offset<previous||typeof c.client!=='string'||!uuid.test(c.client)||
       /^0d1a[0-9a-f]{4}-[0-9a-f]{4}-8/i.test(c.client))throw Error('invalid service claim')
    previous=c.offset
    if(c.offset<start)claim=c
  }
  if(!claim)return
  // Only scan the nearest claim through its first following boundary.
  // Skip large image/tool records through LF without retaining their bytes.
  let input:any,parts:Buffer[]=[],length=0
  for(let pos=claim.offset;pos<start;){
    const buf=Buffer.allocUnsafe(Math.min(128*1024,start-pos))
    if(readSync(fd,buf,0,buf.length,pos)!==buf.length)throw Error('short service read')
    pos+=buf.length
    for(let i=0;i<buf.length;){
      const nl=buf.indexOf(10,i),piece=buf.subarray(i,nl<0?buf.length:nl)
      length+=piece.length
      if(length<=32*1024*1024)parts.push(piece)
      else parts=[]
      if(nl<0)break
      i=nl+1
      const line=parts.length===1?parts[0]!:Buffer.concat(parts)
      parts=[];length=0
      if(!line.includes('event_msg'))continue
      let row
      try{row=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line))}catch{continue}
      if(row?.type!=='event_msg')continue
      const p=row.payload
      if(p?.type==='item_completed'&&p.item?.type==='UserMessage'){
        if(p.thread_id!==b.threadId||p.item.client_id!==claim.client||
           !uuid.test(p.turn_id)||!uuid.test(p.item.id))return
        if(input&&(input.payload.turn_id!==p.turn_id||input.payload.item.id!==p.item.id))return
        input=row
      }else if(p?.type==='task_complete'||p?.type==='turn_aborted'||input&&p?.type==='task_started')return
    }
  }
  if(length)throw Error('unaligned service cursor')
  return input
}
function valid(b:DialogInterval,base:string,cwd:string){
  try{
    const path=b.path
    if(!nonempty(path)||!basename(path).startsWith('rollout-')||
       !path.endsWith('.jsonl')||rolloutId(path)!==b.threadId||!realpathSync(path).startsWith(base+sep)||
       realpathSync(b.cwd)!==cwd||!dialogFile(b,lstatSync(path)))return false
    const head=sessionHead(path,b.fileKey)
    return !!head?.dialog&&head.id===b.threadId&&!!head.cwd&&realpathSync(head.cwd)===cwd
  }catch{return false}
}

// Only absence means legacy. A malformed ledger, an unpinned active
// epoch and stale PID records must never trigger cwd/mtime fallback.
export function readDialog(peer:string,cwd:string,env:NodeJS.ProcessEnv,liveOnly=false):Ledger|null|undefined{
  if(!NAME_RE.test(peer))return null
  const identity='codex-'+peer,run=join(resolveIapeerRoot(env),'state','supervisor'),directory=join(run,'dialog',identity)
  let record,spec
  try{spec=JSON.parse(small(join(run,identity+'.serve.json')))}
  catch(e:any){if(e.code!=='ENOENT')return null}
  try{record=json(join(directory,'bindings.json'),4*1024*1024)}
  catch(e:any){return e.code==='ENOENT'&&spec?.env?.IAPEER_CODEX_DIALOG!=='1'?undefined:null}
  try{
    if(record?.version!==1||record.identity!==identity||!uuid.test(record.generation)||
       !Array.isArray(record.intervals)||record.active!==null&&record.active!==record.intervals.at(-1)?.epoch)return null
    const base=realpathSync(codexSessions(env)),root=realpathSync(cwd)
    const intervals:DialogInterval[]=[],epochs=new Set<string>(),managed=new Set<string>()
    const ends=new Map<string,number>()
    let active:DialogInterval|null=null
    for(const r of record.intervals){
      if(r?.identity!==identity||r.peer!==peer||!uuid.test(r.generation)||!uuid.test(r.epoch)||epochs.has(r.epoch)||
         !uuid.test(r.threadId)||!isAbsolute(r.cwd)||!isAbsolute(r.path)||!offset(r.startedAt)||!offset(r.from)||
         !offset(r.observedTo)||r.observedTo<r.from||!/^host:[1-9]\d* .+/.test(r.hostToken)||
         !offset(r.ownerPid)||!offset(r.tuiPid)||!nonempty(r.ownerToken)||!nonempty(r.tuiToken)||
         r.fileKey!==undefined&&!/^\d+:\d+$/.test(r.fileKey))return null
      epochs.add(r.epoch)
      managed.add(r.path)
      const current=record.active===r.epoch
      if(current?r.generation!==record.generation||r.to!=null||r.endedAt!=null:
        !offset(r.endedAt)||r.to!==r.observedTo)return null
      if(!r.fileKey)continue
      if(r.from<(ends.get(r.fileKey)??0))return null
      ends.set(r.fileKey,r.observedTo)
      if(!current&&liveOnly)continue
      const b={...r,directory}
      if(!valid(b,base,root))continue
      intervals.push(b)
      if(current)active=b
    }
    // On a downgrade the closed journal remains replay evidence, but
    // it is not the selected source of the live embedded TUI. Require
    // a genuinely different supervisor, and still verify its PID/start.
    const last=record.intervals.at(-1)
    let legacyHost:string|undefined
    if(spec&&spec.env?.IAPEER_CODEX_DIALOG!=='1'){
      active=null
      if(last&&spec.env?.PEER_IDENTITY===identity&&spec.env?.PEER_RUNTIME==='codex'&&
         Array.isArray(spec.argv)&&spec.argv.length&&!spec.argv.includes('--remote')){
        try{
          const host=small(join(run,identity+'.pid')).trim()
          if(last.hostToken!=='host:'+host)legacyHost=host
        }catch{/* No live evidence. */}
      }
    }
    return {active,intervals,managed,legacyHost,first:record.intervals[0]?.startedAt}
  }catch{return null}
}
export function sameDialog(a?:DialogInterval|null,b?:DialogInterval|null){
  return a&&b?a.epoch===b.epoch&&a.generation===b.generation&&a.identity===b.identity&&a.threadId===b.threadId&&
    a.path===b.path&&a.fileKey===b.fileKey&&a.from===b.from&&a.hostToken===b.hostToken&&
    a.ownerPid===b.ownerPid&&a.ownerToken===b.ownerToken&&a.tuiPid===b.tuiPid&&a.tuiToken===b.tuiToken:a===b
}

function live(b:DialogInterval,rows:Rows){
  try{
    const host=small(join(b.directory,'..','..',b.identity+'.pid')).trim()
    return b.hostToken==='host:'+host&&b.ownerPid!==b.tuiPid&&
      rows.some(r=>r.pid+' '+r.token===host&&r.pid!==b.ownerPid&&r.pid!==b.tuiPid)&&
      rows.some(r=>r.pid===b.ownerPid&&r.token===b.ownerToken)&&
      rows.some(r=>r.pid===b.tuiPid&&r.token===b.tuiToken)
  }catch{return false}
}
export async function activeDialog(peer:string,cwd:string,env:NodeJS.ProcessEnv,rows?:Rows){
  const d=readDialog(peer,cwd,env,true)
  if(d?.legacyHost)return (rows??await processes()).some(r=>r.pid+' '+r.token===d.legacyHost)?undefined:null
  if(!d?.active)return d===undefined?undefined:null
  const b=d.active
  return live(b,rows??await processes())&&sameDialog(b,readDialog(peer,cwd,env,true)?.active)?b:null
}

// Activity polling is synchronous. Share one short-lived ps snapshot
// across readers, refresh ahead of expiry and never block the HTTP loop.
let snapshot:{at:number;rows:Rows}|undefined,refreshing=false
export function dialogSource(peer:string,cwd:string,env:NodeJS.ProcessEnv){
  const d=readDialog(peer,cwd,env,true)
  if(!d?.active&&!d?.legacyHost)return d===undefined?undefined:null
  const now=Date.now(),age=snapshot?now-snapshot.at:Infinity
  if(!refreshing&&(age<0||age>=500)){
    refreshing=true
    void processes().then(rows=>{snapshot={at:now,rows}},()=>{snapshot=undefined}).finally(()=>{refreshing=false})
  }
  if(!(age>=0&&age<=1500&&snapshot))return null
  if(d.legacyHost)return snapshot.rows.some(r=>r.pid+' '+r.token===d.legacyHost)?undefined:null
  return d.active&&live(d.active,snapshot.rows)?d.active:null
}

// The UUID prefix is negative evidence only. If a receipt is missing
// or conflicts, never let a literal envelope/header acquire privileges.
export function webInput(b:DialogInterval,p:any):'web'|'reserved'|undefined{
  const item=p?.item,id=item?.client_id
  if(typeof id!=='string'||!/^0d1a[0-9a-f]{4}-[0-9a-f]{4}-8/i.test(id))return
  try{
    if(!uuid.test(id)||p.thread_id!==b.threadId||!uuid.test(p.turn_id)||!uuid.test(item.id)||
       !Array.isArray(item.content)||item.content.length!==1||item.content[0]?.type!=='text'||
       !Array.isArray(item.content[0].text_elements)||item.content[0].text_elements.length||
       typeof item.content[0].text!=='string')return 'reserved'
    const r=json(join(b.directory,'inputs',id+'.json'),16384,true)
    if(r?.version!==1||r.identity!==b.identity||r.threadId!==b.threadId||r.clientUserMessageId!==id||
       !uuid.test(r.requestId)||r.turnId!=null&&r.turnId!==p.turn_id||r.itemId!=null&&r.itemId!==item.id||
       r.sha256!==createHash('sha256').update(item.content[0].text).digest('hex'))return 'reserved'
    if(r.generation===b.generation&&r.epoch===b.epoch)return 'web'
    // A queued request can materialize after /resume on the same inode.
    const ledger=json(join(b.directory,'bindings.json'),4*1024*1024)
    if(ledger?.version===1&&ledger.identity===b.identity&&ledger.intervals.some((a:any)=>
       a.identity===b.identity&&a.peer===b.peer&&a.generation===r.generation&&a.epoch===r.epoch&&
       a.threadId===b.threadId&&a.fileKey===b.fileKey&&a.path===b.path&&a.cwd===b.cwd&&offset(a.to)&&a.to<=b.from))return 'web'
  }catch{/* unknown is not IAP */}
  return 'reserved'
}
