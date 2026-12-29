// A queued acceptance pins the root but not the later native turn. An
// incremental reader cannot rule out an earlier copy: require the entire
// witnessed prefix, including inputs the display parser would suppress.
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat,open} from 'node:fs/promises'
import {CodexScope} from './codexScope.ts'
import type {DialogInterval} from './dialogBinding.ts'
import type {InputWitness} from './iapProof.ts'
import {batches} from './primary.ts'

type Line=Parameters<InputWitness>[1]
type Pair={turn:string;text:string;user?:string;item?:string}
const maxBytes=192*1024*1024
const digest=(s:string)=>createHash('sha256').update(s,'utf16le').digest('hex')
const normalize=(s:string)=>s.replace(/\r/g,'').trim()
const fingerprint=({row,offset,end}:Line)=>offset+':'+end+':'+digest(JSON.stringify(row))
const completeRoot=(b:DialogInterval)=>b.from===0&&Number.isSafeInteger(b.observedTo)&&
  b.observedTo>0&&b.observedTo<=maxBytes&&(b.to==null||b.to===b.observedTo)

/** Negative evidence only. Call confirms AFTER the complete scan and only
 * for the exact two lines already checked by verifyIapInput as unpinned.
 * Retain offsets and commitments, never transcript text or tool output. */
export class QueuedInputs {
  private scope:CodexScope
  private turns=new Set<string>()
  private pairs=new Map<string,Pair|null>()
  private turn?:string
  private at=0
  private limit:number
  constructor(b:DialogInterval){
    this.scope=new CodexScope(b.threadId,b)
    this.limit=completeRoot(b)?b.observedTo:0
  }
  observe(row:any,offset:number,end:number){
    if(!this.limit)return
    if(offset!==this.at||!Number.isSafeInteger(end)||end<=offset||end>this.limit||
       end-offset>16*1024*1024+1||!this.index(row,offset,end))this.limit=0
    this.at=end
  }
  private index(row:any,offset:number,end:number){
    const p=row?.payload
    if(typeof row?.type!=='string'||!p||typeof p!=='object'||(row.type==='session_meta')!==(offset===0))return false
    const accepted=this.scope.accept(row)
    if(!offset)return accepted&&p.id===this.scope.session&&typeof p.cwd==='string'&&
      (p.source!=='vscode'||p.session_id===p.id)
    const event=row.type==='event_msg'
    if(event&&p.type==='task_started'){
      if(!accepted||!p.turn_id||this.turns.has(p.turn_id)||this.turns.size>=65536)return false
      this.turns.add(p.turn_id)
      this.turn=p.turn_id
      return true
    }
    if(event&&(p.type==='task_complete'||p.type==='turn_aborted')){
      if(!accepted||!this.turn||p.turn_id!==this.turn)return false
      this.turn=undefined
      return true
    }
    if(this.turn&&p.turn_id!=null&&p.turn_id!==this.turn)return false
    const user=row.type==='response_item'&&p.type==='message'&&p.role==='user'
    const item=event&&p.type==='item_completed'&&p.item?.type==='UserMessage'
    const mirror=event&&p.type==='user_message'
    if(!user&&!item&&!mirror)return true
    const content=mirror?[{text:p.message}]:item?p.item.content:p.content
    if(!Array.isArray(content))return false
    for(const c of content){
      if(typeof c?.text!=='string'||!c.text.includes('['))continue
      const text=normalize(c.text)
      for(const match of text.matchAll(/\[iapeer deliveryId=([0-9a-f-]{36})\]/g)){
        const id=match[1],prior=this.pairs.get(id)
        if(prior===null)continue
        if(this.pairs.size>=65536)return false
        if(!accepted||!this.turn||content.length!==1||match.index+match[0].length!==text.length||
           item&&(!p.item.client_id||/^0d1a[\da-f]{4}-[\da-f]{4}-8/i.test(p.item.client_id))){
          this.pairs.set(id,null)
          continue
        }
        // A legacy mirror may agree with this same turn, never establish
        // either half of a pair or excuse another user/item occurrence.
        const key=digest(text)
        const pair=prior??{turn:this.turn,text:key}
        if(pair.turn!==this.turn||pair.text!==key||user&&pair.user||item&&pair.item){
          this.pairs.set(id,null)
          continue
        }
        if(!mirror)pair[user?'user':'item']=fingerprint({row,offset,end})
        this.pairs.set(id,pair)
      }
    }
    return true
  }
  confirms(user:Line,completed:Line,turn:string):boolean{
    if(!this.limit||this.at!==this.limit)return false
    const text=user.row?.payload?.content?.[0]?.text
    const id=typeof text==='string'&&/\[iapeer deliveryId=([0-9a-f-]{36})\]$/.exec(normalize(text))?.[1]
    const pair=id?this.pairs.get(id):undefined
    return !!pair&&pair.turn===turn&&pair.user===fingerprint(user)&&pair.item===fingerprint(completed)
  }
}

// Live path only. The caller rechecks the dialog grant after the async
// scan. A growing or rewritten file during the read is not one snapshot.
export async function uniqueQueuedInput(b:DialogInterval,user:Line,completed:Line,turn:string):Promise<boolean>{
  if(!completeRoot(b))return false
  const pin={...b}
  try{
    const fd=await open(pin.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const before=await fd.stat({bigint:true})
      if(!before.isFile()||before.nlink!==1n||before.size<pin.observedTo||
         before.dev+':'+before.ino!==pin.fileKey)return false
      const queue=new QueuedInputs(pin)
      let at=0
      for await(const lines of batches(fd,pin.observedTo,()=>{})){
        for(const line of lines){
          const offset=at
          at+=Buffer.byteLength(line)+1
          queue.observe(JSON.parse(line),offset,at)
        }
      }
      const after=await lstat(pin.path,{bigint:true})
      return after.isFile()&&before.dev===after.dev&&before.ino===after.ino&&
        before.size===after.size&&before.mtimeNs===after.mtimeNs&&before.ctimeNs===after.ctimeNs&&
        queue.confirms(user,completed,turn)
    }finally{await fd.close()}
  }catch{return false}
}
