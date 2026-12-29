import type {Database} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {inboundFromText,lineTime,profileRows} from './activity.ts'
import {confirmedInputs,type SpeechAnchor} from './confirmedInputs.ts'
import {activeDialog,readDialog,sameDialog,type DialogInterval} from './dialogBinding.ts'
import type {StoredTurn} from './history.ts'
import {IapLinks} from './iapLinks.ts'
import {uniqueQueuedInput} from './iapQueue.ts'
import {verifyIapInput,type InputWitness} from './iapProof.ts'

const wait=(ms:number)=>new Promise<void>(done=>setTimeout(done,ms))

// Capture on the existing activity reader even with no open page. Recovery
// is for retained work rows only; neither path writes a chat message.
export class IapRecovery {
  readonly links:IapLinks
  private stopped=false
  private backlog=new Map<string,StoredTurn[]>()
  private flights=new Map<string,Promise<void>>()
  private queued:Promise<void>=Promise.resolve()
  private settling=new Map<string,Promise<void>>()
  constructor(db:Database,private env:NodeJS.ProcessEnv,private speech?:SpeechAnchor){this.links=new IapLinks(db)}
  stop(){this.stopped=true;this.backlog.clear()}

  private async authorised(b:DialogInterval){
    const {peer,cwd}=b
    const d=readDialog(peer,cwd,this.env)
    if(!d)return false
    const pin=d.intervals.find(row=>sameDialog(b,row))
    if(!pin||pin.observedTo<b.observedTo)return false
    return pin.to!==undefined||sameDialog(pin,await activeDialog(peer,cwd,this.env))
  }
  witness:InputWitness=(interval,user,item,turn,key)=>{
    if(this.stopped||this.links.hasInput(key)||this.settling.has(key))return
    const b={...interval}
    const capture=(unique=false)=>{
      const proof=verifyIapInput(b,user,item,turn,()=>unique)
      if(!proof||typeof proof==='string')return proof
      const inbound=inboundFromText(proof.rendered),at=lineTime(item.row)
      if(inbound&&at)this.links.capture(b.peer,[{delivery:proof.deliveryId,thread:b.threadId,turn,
        item:item.row.payload.item.id,inputKey:key,at,inbound,anchors:new Set()}],[])
    }
    let status=capture()
    if(!status||this.settling.size>=16)return
    // A native item can beat the host's atomic acceptance rewrite.
    const task=(async()=>{
      for(const ms of [80,240,500,1000]){
        if(status!=='pending')break
        await wait(ms)
        if(this.stopped||!await this.authorised(b)||this.stopped)return
        status=capture()
      }
      if(status!=='unpinned')return
      // A burst of queued sends must not start parallel rollout scans.
      this.queued=this.queued.then(async()=>{
        if(!this.stopped&&await this.authorised(b)&&await uniqueQueuedInput(b,user,item,turn)&&
            await this.authorised(b)&&!this.stopped)capture(true)
      }).catch(()=>{})
      await this.queued
    })().catch(()=>{}).finally(()=>this.settling.delete(key))
    this.settling.set(key,task)
  }
  waiting(key?:string){return key?this.settling.get(key):undefined}

  recover(rows:readonly StoredTurn[]){
    for(const row of rows){
      if(!this.links.needs(row))continue
      const group=this.backlog.get(row.peer)??[]
      group.push(row);this.backlog.set(row.peer,group)
    }
    // The selected peer can jump the queue. Bound all other disk traffic
    // to one background reader and release each peer's memory on completion.
    void (async()=>{
      for(const peer of this.backlog.keys())await this.ready(peer)
    })()
  }
  async beforeHistory(peer:string,turns:StoredTurn[]){
    await this.ready(peer)
    const pending=new Set<Promise<void>>()
    for(const t of turns){
      const cause=this.waiting(t.inbound?.inputKey)
      if(cause)pending.add(cause)
      for(const s of t.steps)if(s.kind==='inbound'){
        const item=this.waiting(s.inputKey)
        if(item)pending.add(item)
      }
    }
    if(pending.size)await Promise.all(pending)
  }
  ready(peer:string){
    const prior=this.flights.get(peer)
    if(prior)return prior
    const group=this.backlog.get(peer)
    if(this.stopped||!group)return
    this.backlog.delete(peer)
    const task=this.replay(peer,group).catch(()=>{}).finally(()=>this.flights.delete(peer))
    this.flights.set(peer,task)
    return task
  }
  private async replay(peer:string,group:StoredTurn[]){
    const profiles=profileRows(this.env).filter(p=>p.personality===peer)
    if(profiles.length!==1||typeof profiles[0]?.cwd!=='string')return
    const cwd=profiles[0].cwd
    const ledger=readDialog(peer,cwd,this.env)
    if(!ledger)return
    const prefixes=new Set<string>()
    for(const t of group)for(const s of t.steps){
      if(s.kind!=='text'&&s.kind!=='inbound'&&s.sourceHash)prefixes.add(s.sourceHash.slice(0,32))
    }
    let budget=192*1024*1024
    for(const b of ledger.intervals.slice().reverse()){
      if(this.stopped)break
      const prefix=createHash('sha256').update(basename(b.path)).digest('hex').slice(0,32)
      if(!prefixes.has(prefix)&&!group.some(t=>t.endedAt>=b.startedAt&&(b.endedAt==null||t.startedAt<=b.endedAt)))continue
      const size=b.observedTo-b.from
      if(size>budget||size<=0)continue
      try{
        if(!await this.authorised(b))continue
        budget-=size
        const result=await confirmedInputs(b,()=>{if(this.stopped)throw Error('stopped')},this.speech)
        if(result.inputs.length&&await this.authorised(b)&&!this.stopped)this.links.capture(peer,result.inputs,group)
      }catch{/* A missing or torn interval cannot authorise a neighbour. */}
    }
  }
}
