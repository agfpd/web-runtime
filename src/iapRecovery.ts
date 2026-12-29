import type {Database} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {inboundFromText,lineTime,profileRows} from './activity.ts'
import {confirmedInputs,type SpeechAnchor} from './confirmedInputs.ts'
import {activeDialog,readDialog,sameDialog,type DialogInterval} from './dialogBinding.ts'
import type {StoredTurn} from './history.ts'
import {IapLinks} from './iapLinks.ts'
import {queuedPrefix,readQueue,samePrefix,type QueuedInputs} from './iapQueue.ts'
import {verifyIapInput,type InputWitness} from './iapProof.ts'

const scanKey=(b:DialogInterval)=>JSON.stringify([b.peer,b.generation,b.epoch,b.path,b.threadId,b.fileKey,b.from,b.observedTo])
const wait=(ms:number)=>new Promise<void>(done=>setTimeout(done,ms))

// Capture on the existing activity reader even with no open page. Recovery
// is for retained work rows only; neither path writes a chat message.
export class IapRecovery {
  readonly links:IapLinks
  private stopped=false
  private backlog=new Map<string,StoredTurn[]>()
  private flights=new Map<string,Promise<void>>()
  private queued:Promise<void>=Promise.resolve()
  private scans=new Map<string,Promise<QueuedInputs|undefined>>()
  private missing=new Map<string,Promise<void>>()
  private settling=new Map<string,Promise<void>>()
  constructor(db:Database,private env:NodeJS.ProcessEnv,private speech?:SpeechAnchor){this.links=new IapLinks(db)}
  stop(){this.stopped=true;this.backlog.clear()}

  private async authorised(b:DialogInterval,prefix?:DialogInterval[]){
    const {peer,cwd}=b
    const d=readDialog(peer,cwd,this.env)
    if(!d)return false
    const pin=d.intervals.find(row=>sameDialog(b,row))
    if(!pin||pin.observedTo<b.observedTo||prefix&&!samePrefix(prefix,queuedPrefix(pin,d.intervals)))return false
    return pin.to!==undefined||sameDialog(pin,await activeDialog(peer,cwd,this.env))
  }
  // One immutable snapshot per burst, never a positive cache for later
  // calls. The previous grants are only used to veto duplicate carriers.
  private scan(b:DialogInterval){
    const id=scanKey(b)
    const running=this.scans.get(id)
    if(running)return running
    const task=this.queued.then(async()=>{
      for(let attempt=0;attempt<2&&!this.stopped;attempt++){
        const d=readDialog(b.peer,b.cwd,this.env)
        const prefix=d&&queuedPrefix(b,d.intervals)
        if(!prefix||!await this.authorised(b,prefix))return
        const index=await readQueue(b,prefix)
        if(index&&await this.authorised(b,prefix)&&!this.stopped)return index
      }
    }).finally(()=>this.scans.delete(id))
    this.queued=task.then(()=>{},()=>{})
    this.scans.set(id,task)
    return task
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
    if(!status||this.settling.size>=128)return
    // A native item can beat the host's atomic acceptance rewrite.
    const task=(async()=>{
      for(const ms of [80,240,500,1000]){
        if(status!=='pending')break
        await wait(ms)
        if(this.stopped||!await this.authorised(b)||this.stopped)return
        status=capture()
      }
      if(status!=='unpinned')return
      const index=await this.scan(b)
      if(!this.stopped&&index?.confirms(user,item,turn))capture(true)
    })().catch(()=>{}).finally(()=>this.settling.delete(key))
    this.settling.set(key,task)
  }
  // A cold attach may start after task_started. An item alone is not a
  // proof: wait for a split poll, then re-read the bounded native task
  // with the same fences as recovery. Only the requested keys can land.
  ensure(interval:DialogInterval,key:string){
    if(this.stopped||this.waiting(key)||this.links.hasInput(key)||this.missing.size>=128)return
    const task=(async()=>{
      await wait(650)
      const pending=this.settling.get(key)
      if(pending)return pending
      if(this.stopped||this.links.hasInput(key))return
      await this.catchUp(interval,key)
    })().catch(()=>{}).finally(()=>this.missing.delete(key))
    this.missing.set(key,task)
  }
  private catchups=new Map<string,Promise<void>>()
  private async catchUp(interval:DialogInterval,key:string){
    const id=scanKey(interval)
    const running=this.catchups.get(id)
    if(running)return running
    if(this.stopped||this.links.hasInput(key))return
    const task=(async()=>{
      const ledger=readDialog(interval.peer,interval.cwd,this.env)
      const b=ledger&&ledger.intervals.find(row=>sameDialog(interval,row))
      if(!b||b.observedTo<interval.observedTo||b.observedTo-b.from>192*1024*1024)return
      const prefix=queuedPrefix(b,ledger.intervals)
      if(!await this.authorised(b,prefix))return
      const result=await confirmedInputs(b,()=>{if(this.stopped)throw Error('stopped')},undefined,prefix)
      if(!await this.authorised(b,prefix)||this.stopped)return
      const matches=result.inputs.filter(hit=>this.missing.has(hit.inputKey))
      if(matches.length)this.links.capture(b.peer,matches,[])
    })().finally(()=>this.catchups.delete(id))
    this.catchups.set(id,task)
    await task
  }
  waiting(key?:string){return key?this.missing.get(key)??this.settling.get(key):undefined}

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
        const chain=b.observedTo<=budget?queuedPrefix(b,ledger.intervals):undefined
        const cost=chain?b.observedTo:size
        for(let attempt=0;attempt<2&&cost<=budget;attempt++){
          if(this.stopped||!await this.authorised(b,chain))break
          budget-=cost
          const result=await confirmedInputs(b,()=>{if(this.stopped)throw Error('stopped')},this.speech,chain)
          if(!await this.authorised(b,chain)||this.stopped)break
          if(result.inputs.length)this.links.capture(peer,result.inputs,group)
          if(!result.pending)break
          await wait(150)
        }
      }catch{/* A missing or torn interval cannot authorise a neighbour. */}
    }
  }
}
