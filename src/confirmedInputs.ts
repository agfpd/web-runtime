// Recover proofs from one authorised Codex interval. A transcript occurrence
// is only a candidate; don't discover sessions or read the account history.
import {constants} from 'node:fs'
import {open} from 'node:fs/promises'
import {bindSource,inboundFromText,lineTime,nativeParser} from './activity.ts'
import {CodexScope} from './codexScope.ts'
import {dialogFile,type DialogInterval} from './dialogBinding.ts'
import type {StoredInbound,StoredToolStep} from './history.ts'
import {InputPairs,verifyIapInput,type InputWitness} from './iapProof.ts'
import {QueuedInputs} from './iapQueue.ts'
import {batches} from './primary.ts'

type Step=Omit<StoredToolStep,'outcome'>&{outcome?:string}
type Evidence={anchors:Set<string>;nativeSteps?:Step[];speech?:{id:number;at:number}[]}
export type ConfirmedInput=Evidence&{
  delivery:string;thread:string;turn:string;item:string;inputKey:string;at:number;inbound:StoredInbound
}
export type SpeechAnchor=(peer:string,thread:string,turn:string,item:string,at:number,text:string)=>number|undefined

// Call only with a validated readDialog interval. Recheck the binding
// after the asynchronous read before committing any result.
export async function confirmedInputs(b:DialogInterval,guard:()=>void,speech?:SpeechAnchor,prefix:DialogInterval[]=[]){
  const fd=await open(b.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  const scopes=new Map<string,Evidence>()
  const calls=new Map<string,number>()
  const hits=new Map<string,ConfirmedInput>()
  const repeated=new Set<string>()
  const index=new QueuedInputs(b,prefix)
  const queued:Parameters<InputWitness>[]=[]
  let pending=false,stable=false
  function confirm(...args:Parameters<InputWitness>){
    const [,user,item,turn,inputKey]=args
    const proof=verifyIapInput(b,user,item,turn,()=>stable&&index.confirms(user,item,turn))
    if(proof==='pending'){pending=true;return}
    if(proof==='unpinned'){queued.push(args);return}
    if(!proof)return
    const inbound=inboundFromText(proof.rendered),instant=lineTime(item.row)
    if(!inbound||!instant)return
    const previous=hits.get(proof.deliveryId)
    if(previous){repeated.add(turn);repeated.add(previous.turn);return}
    hits.set(proof.deliveryId,{delivery:proof.deliveryId,inputKey,at:instant,
      thread:b.threadId,turn,item:item.row.payload.item.id,inbound,anchors:new Set()})
  }
  try{
    const start=await fd.stat()
    if(!dialogFile(b,start))throw Error('dialog changed')
    const scope=new CodexScope(b.threadId,b)
    const parse=nativeParser('codex',undefined,undefined,b.threadId,scope)!
    const pairs=new InputPairs(b,confirm)
    // The restart prefix proves only absence of another occurrence.
    // Never feed a row outside this interval to activity or receipt lookup.
    if(prefix.length)await index.prime(fd,guard)
    let turn:string|undefined,at=b.from
    for await(const lines of batches(fd,b.observedTo,guard,b.from)){
      for(const line of lines){
        const offset=at
        at+=Buffer.byteLength(line)+1
        if(!line)continue
        const row=JSON.parse(line),p=row.payload
        index.observe(row,offset,at)
        const events=parse(row)
        if(!scope.accepted)continue
        if(scope.started||scope.terminal){
          if(turn&&scope.started)delete scopes.get(turn)!.nativeSteps
          turn=scope.started?scope.turn:undefined
          pairs.reset(turn)
          if(turn){
            if(scopes.has(turn))repeated.add(turn)
            scopes.set(turn,{anchors:new Set(),nativeSteps:[],speech:[]})
            calls.clear()
          }
        }
        if(!turn||turn!==scope.turn)continue
        pairs.observe(row,{offset,end:at},events.find(e=>e.kind==='inbound-step')?.inputKey)
        const evidence=scopes.get(turn)!
        if(speech&&row.type==='event_msg'&&p.type==='item_completed'&&p.item?.type==='AgentMessage'&&
           p.thread_id===b.threadId&&p.turn_id===turn&&typeof p.item.id==='string'&&
           ['commentary','final_answer'].includes(p.item.phase)&&Array.isArray(p.item.content)){
          const text=p.item.content.filter((c:any)=>c?.type==='Text'&&typeof c.text==='string').map((c:any)=>c.text).join('')
          const time=lineTime(row)
          if(time&&text){
            const id=speech(b.peer,b.threadId,turn,p.item.id,time,text)
            if(id)evidence.speech!.push({id,at:time})
          }
        }
        for(const e of bindSource(b.path,'codex',row,events)){
          if(e.kind!=='tool')continue
          if(e.sourceHash)evidence.anchors.add(e.sourceHash)
          const steps=evidence.nativeSteps
          if(!steps)continue
          const {tool,outbound,label,outcome,input,inputTruncated,isError}=e
          const step={at:e.at,tool,label,outcome,...(outbound?{outbound,input,inputTruncated,isError}:{})}
          const prior=e.callId?calls.get(e.callId):undefined
          if(prior!==undefined){
            if(!outbound||steps[prior]!.outbound)delete evidence.nativeSteps
            else steps[prior]={...step,at:steps[prior]!.at}
          }else{
            if(e.callId)calls.set(e.callId,steps.length)
            steps.push(step)
          }
        }
      }
    }
    guard()
    const end=await fd.stat()
    if(at!==b.observedTo||!dialogFile(b,end))throw Error('incomplete interval')
    stable=start.size===end.size&&start.mtimeMs===end.mtimeMs&&start.ctimeMs===end.ctimeMs
    if(turn)delete scopes.get(turn)!.nativeSteps
    if(stable)for(const args of queued.splice(0))confirm(...args)
    else if(queued.length)pending=true
    const inputs=[...hits.values()].filter(hit=>!repeated.has(hit.turn))
    for(const hit of inputs)Object.assign(hit,scopes.get(hit.turn))
    return {inputs,pending}
  }finally{await fd.close()}
}
