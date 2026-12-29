import {additions,type NameIndex} from './actionIndex.ts'
import {kinds,webActions,type Extra} from './external.ts'
import {mcpNames,identifier,type McpNames} from './mcp.ts'
import {OwnerActions} from './ownerAction.ts'
import {fields,restricted,publicText,correspondence,messageBody} from './visibility.ts'
import {createHmac, randomBytes} from 'node:crypto'
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {liveCommitments,historyFilePath, type StoredInbound, type StoredTurn, type StoredToolStep} from './history.ts'
import type {ActivityEvent} from './activity.ts'
import type {ConsoleServerOptions} from './server.ts'
import {primary,supported,type Target} from './primary.ts'
import {NAME_RE} from './constants.ts'

const nonce=()=>randomBytes(16).toString('hex')
const reply=(status:number, body:unknown={ok:false})=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}})
const tools=new Set(['Shell','Read','Bash','exec_command','exec','Patch','Computer Use','js','shell','Edit','Write','Grep','Glob','apply_patch','write_stdin','bash','read','edit','write','grep','glob'])
function eligible(s:StoredToolStep){
  return !s.outbound&&s.tool!=='IAP'&&(tools.has(s.tool)||(identifier(s.tool)&&s.tool.length<=128))
}
function pick(row:object,keys:string[]){
  return Object.fromEntries(keys.filter(k=>Object.hasOwn(row,k)).map(k=>[k,(row as any)[k]]))
}
const eventKeys=['kind','peer','turnId','ts','seq','at']
function inbound(s:{body:string;topic?:string;attachments?:string[]}){
  const {topic,attachments}=s
  return {...pick(s,[...eventKeys,'from','fromRuntime','fromIntelligence','sentAt','bodyTruncated']),
    body:correspondence(s.body),...(topic&&!restricted(topic)?{topic}:{}),
    ...(attachments?.length?{attachments:attachments.map(()=> 'file')}:{})}
}
function comment(s:{text:string;phase?:unknown}){
  const phase=s.phase
  return {...pick(s,[...eventKeys,'textTruncated']),text:publicText(s.text),
    ...(phase==='commentary'||phase==='final_answer'||phase==='helper'?{phase}:{})}
}
function status(value:unknown){
  return typeof value==='string'&&(/^exit -?[0-9]{1,10}$/.test(value)||['accepted','queued','pending','failed','unknown','finished'].includes(value))?value:undefined
}
type Mode={enabled:boolean,revision:string}
type LiveTool=Extract<ActivityEvent,{kind:'tool'}>
export class ToolDetails{
  private readonly file:string
  private readonly key=randomBytes(32)
  private revision=nonce()
  private listeners=new Set<(mode:Mode)=>void>()
  readonly owner:OwnerActions
  constructor(private env:NodeJS.ProcessEnv,
    private proof?:(peer:string,turn:string,index:string,s:StoredInbound)=>{at:number}|undefined){
    this.owner=new OwnerActions(env.IAPEER_OWNER_ACTION_KEY_FILE)
    this.file=join(dirname(historyFilePath(env)),'tool-mode')
  }
  private current():Mode{
    let enabled=false
    try{enabled=readFileSync(this.file,'utf8')==='detailed\n'}catch{}
    return {enabled,revision:this.revision}
  }
  turnHead(peer:string,starts:number[],version:number){
    // Opaque equality hints only; never evidence of authority.
    const hint=(fields:unknown[])=>createHmac('sha256',this.key).update(JSON.stringify(fields)).digest('hex').slice(0,16)
    return hint(['sessions-v1',peer,starts])+hint(['turns-v1',peer,version,this.revision,this.owner.enabled])
  }
  pulse(){return {...this.current(),at:Date.now()}}
  listen(fn:(mode:Mode)=>void){
    this.listeners.add(fn)
    fn(this.current())
    return ()=>this.listeners.delete(fn)
  }
  private id(peer:string,turn:string,index:string,s:StoredToolStep){
    const live=liveCommitments.get(s)
    const key=live?[peer,turn,'invocation',live,s.tool,s.sourceHash]:[peer,turn,index,s]
    return createHmac('sha256',this.key).update(JSON.stringify(key)).digest('hex').slice(0,32)
  }
  // Provider identifiers can themselves embed error bodies (OpenCode).
  private publicCall(peer:string,turn:string,id:string){
    return createHmac('sha256',this.key).update(JSON.stringify([peer,turn,id])).digest('hex').slice(0,32)
  }
  // This domain resolves to the message *only*. The ledger holds the exact
  // parsed body (also on pre-commitment turns); never reparse an envelope
  // from a script, tool result or neighbouring reply.
  // Lookup hint only. Recheck the HMAC against the current row; do not
  // retain a second copy of any body or rehash the whole turn per request.
  private messageSlots=new WeakMap<StoredTurn['steps'],Map<string,number>>()
  private messageId(peer:string,turn:string,index:string,s:StoredInbound|StoredToolStep){
    const live=liveCommitments.get(s)
    return createHmac('sha256',this.key).update(JSON.stringify(['iap-body-v1',peer,turn,live||index,live?null:s])).digest('hex').slice(0,32)
  }
  private receive(s:StoredInbound,peer:string,turn:string,index:string,enabled:boolean){
    const proved=this.proof?.(peer,turn,index,s)
    return {...inbound(s),...(proved?{...proved,verifiedIap:true}:{legacyIap:true}),
      ...(enabled?{messageId:this.messageId(peer,turn,index,s)}:{})}
  }
  private recovered=new WeakMap<StoredTurn['steps'],Map<string,StoredToolStep>>()
  private titleId(id:string){
    return createHmac('sha256',this.key).update('action-title-v1:'+id).digest('hex').slice(0,32)
  }
  private project(s:StoredToolStep,peer:string,turn:string,index:string,enabled?:boolean,prior?:McpNames&Extra){
    const {input,output,label}=s
    // Project by allowlist: additions to the source format are never public by default.
    const row:Record<string,unknown>={}
    for(const key of ['peer','ts','seq','turnId','callId','kind','at','tool','outbound','inputTruncated','outputTruncated','isError']){
      if(Object.hasOwn(s,key))row[key]=(s as unknown as Record<string,unknown>)[key]
    }
    if(typeof row.callId==='string')row.callId=this.publicCall(peer,turn,row.callId)
    if(status(s.outcome))row.outcome=s.outcome
    if(s.outbound && s.tool==='IAP')return {...row,verifiedIap:true,...((enabled??this.owner.enabled)?{detailId:this.id(peer,turn,index,s),messageId:this.messageId(peer,turn,index,s)}:{}),input:correspondence(input??''),label:label&&/^[a-z][a-z0-9-]{0,31} · ([a-z][a-z0-9-]{0,31}( [(]requested[)])?|channel unknown)$/.test(label)?label:undefined}
    if(!s.outbound&&s.tool!=='IAP'&&s.tool!=='send_to_peer'){
      const names=s.mcpServer||s.mcpTool?s:prior
      if(names)Object.assign(row,mcpNames(names.mcpServer,names.mcpTool))
    }
    const owner=enabled??this.owner.enabled
    const meta=prior??s
    if(!s.outbound){
      if(s.tool==='Web'&&webActions.includes(s.webAction??''))row.webAction=s.webAction
      if((s.tool==='Action'||s.tool==='MCP')&&identifier(meta.actionName))row.actionName=meta.actionName
      if(s.tool==='MCP'&&identifier(meta.appName))row.appName=meta.appName
      Object.assign(row,kinds(s.tool,meta.actionKinds))
      if(owner&&s.sourceHash&&(s.tool==='Web'&&s.webAction&&meta.caption||meta.caption&&row.mcpServer==='cua_repl'&&row.mcpTool==='js'))
        row.webTitleId=this.titleId(this.id(peer,turn,index,s))
    }
    if(!eligible(s))row.tool='Tool'
    return {...row,completed:output!==undefined,scriptCompleted:output?.startsWith('Script completed\n'),
      ...(owner||(eligible(s)&&s.tool!=='Web'&&s.tool!=='Action')?{detailId:this.id(peer,turn,index,s)}:{})}
  }
  history(t:StoredTurn,names?:NameIndex){
    const enabled=this.owner.enabled
    const slots=new Map<string,number>()
    const original=t.steps.map((s,i)=>{
      if(s.kind==='text')return comment(s)
      const row=s.kind==='inbound'?this.receive(s,t.peer,t.id,'h'+i,enabled):this.project(s,t.peer,t.id,'h'+i,enabled,s.sourceHash?names?.get(s.sourceHash):undefined)
      if('messageId' in row&&row.messageId)slots.set(row.messageId,i)
      return row
    })
    const inserts=additions(t,names)
    const steps:typeof original=[]
    const extra=new Map<string,StoredToolStep>()
    for(let i=0;i<=original.length;i++){
      for(const s of inserts.get(i)??[]){
        const k='native:'+s.sourceHash
        const projected=this.project(s,t.peer,t.id,k,enabled)
        if(projected.detailId)extra.set(projected.detailId,s)
        steps.push(projected)
      }
      const s=t.steps[i]
      if(s&&!(t.runtime==='opencode'&&!t.actionsIndexed&&s.kind!=='text'&&s.kind!=='inbound'&&['compact','permission','session.error','interrupt'].includes(s.tool)&&!(s.sourceHash&&names?.has(s.sourceHash))))steps.push(original[i]!)
    }
    if(extra.size)this.recovered.set(t.steps,extra)
    if(slots.size)this.messageSlots.set(t.steps,slots)
    return {...pick(t,['id','peer','runtime','startedAt','endedAt','durationMs','tokens','afterId','bodiesTrimmed']),
      inbound:t.inbound&&this.receive(t.inbound,t.peer,t.id,'cause',enabled),steps}
  }
  event(e:ActivityEvent){
    if(e.kind==='tool')return this.project(e,e.peer,e.turnId,'l'+e.seq+':'+(e.callId||''))
    if(e.kind==='tool-result'){
      const {output,peer,ts,seq,turnId,callId,kind,outputTruncated,isError}=e
      const r={peer,ts,seq,turnId,callId:callId&&this.publicCall(peer,turnId,callId),kind,outputTruncated,isError}
      return {...r,completed:true,scriptCompleted:output?.startsWith('Script completed\n')}
    }
    if(e.kind==='text')return comment(e)
    if(e.kind==='inbound'||e.kind==='inbound-step')return this.receive(e,e.peer,e.turnId,'l'+e.seq,this.owner.enabled)
    if(e.kind==='turn-end'&&e.finalSeq!==undefined&&Number.isSafeInteger(e.finalSeq)&&e.finalSeq>0&&e.finalSeq<e.seq)
      return {...pick(e,[...eventKeys,'durationMs','steps','tokens']),finalSeq:e.finalSeq}
    return pick(e,[...eventKeys,'runtime','afterId','durationMs','steps','tokens','chars'])
  }
  private message(opts:ConsoleServerOptions,peer:string,turn:string,id:string){
    const row=opts.turns?.getTurn?.(peer,turn)??opts.activity?.detailTurn?.(peer,turn)??
      (!opts.turns?.getTurn?opts.turns?.query({peer,limit:500}).find(t=>t.peer===peer&&t.id===turn):undefined)
    const match=(s:StoredInbound|StoredToolStep,index:string,runtime:string)=>{
      if(this.messageId(peer,turn,index,s)!==id)return
      if('body' in s)return {verified:!!this.proof?.(peer,turn,index,s),party:s.from,runtime,body:s.body,truncated:s.bodyTruncated}
      return {verified:true,party:s.label?.split(' · ')[0],runtime,body:s.input,truncated:s.inputTruncated,step:s}
    }
    if(row){
      const cause=row.inbound&&match(row.inbound,'cause',row.runtime)
      if(cause)return cause
      const slot=this.messageSlots.get(row.steps)?.get(id)
      const start=slot??0,end=slot===undefined?row.steps.length:slot+1
      for(let i=start;i<end;i++){
        const s=row.steps[i]
        if(!s||s.kind==='text'||s.kind!=='inbound'&&(!s.outbound||s.tool!=='IAP'))continue
        const found=match(s,'h'+i,row.runtime)
        if(found)return found
      }
    }
    const ring=opts.activity?.detailEvents?.(peer)??[]
    const runtime=row?.runtime||ring.filter(e=>e.peer===peer&&e.turnId===turn).find(e=>e.kind==='turn-start')?.runtime
    if(!runtime)return
    for(const e of ring){
      if(e.peer!==peer||e.turnId!==turn)continue
      if(e.kind==='inbound'||e.kind==='inbound-step'||e.kind==='tool'&&e.outbound&&e.tool==='IAP'){
        const found=match(e,'l'+e.seq+(e.kind==='tool'?':'+(e.callId||''):''),runtime)
        if(found)return found
      }
    }
  }
  private find(opts:ConsoleServerOptions,peer:string,turn:string,id:string):Target|undefined{
    // Read the original record only. No second history, no transcript or file API.
    const row=opts.turns?.getTurn?.(peer,turn)??opts.activity?.detailTurn?.(peer,turn)??
      (!opts.turns?.getTurn?opts.turns?.query({peer,limit:500}).find(t=>t.peer===peer&&t.id===turn):undefined)
    const matches=(key:string)=>key===id||this.titleId(key)===id
    if(row){
      const extras=this.recovered.get(row.steps)
      if(extras)for(const [key,step] of extras)if(matches(key)&&this.id(peer,turn,'native:'+step.sourceHash,step)===key)
        return {step,sequence:[step],slot:0,runtime:row.runtime,titleOnly:key!==id}
    }
    const h=row?.steps.find((s,i)=>s.kind!=='text'&&s.kind!=='inbound'&&matches(this.id(peer,turn,'h'+i,s)))
    if(row&&h&&h.kind!=='text'&&h.kind!=='inbound'){
      const sequence=row.steps.filter((s):s is StoredToolStep=>s.kind!=='text'&&s.kind!=='inbound')
      return {step:h,sequence,slot:sequence.indexOf(h),runtime:row.runtime,titleOnly:this.id(peer,turn,'h'+row.steps.indexOf(h),h)!==id}
    }
    if(!opts.activity)return
    const ring:ActivityEvent[]=[]
    const collect=(e:ActivityEvent)=>{if(e.peer===peer&&e.turnId===turn)ring.push(e)}
    if(opts.activity.detailEvents)opts.activity.detailEvents(peer).forEach(collect)
    else opts.activity.subscribe(peer,collect)() // replay-only adapters
    const calls=ring.filter((e):e is LiveTool=>e.kind==='tool')
    const liveId=(e:LiveTool)=>this.id(peer,turn,'l'+e.seq+':'+(e.callId||''),e)
    const step=calls.find(e=>matches(liveId(e)))
    if(!step)return
    const runtime=ring.find(e=>e.kind==='turn-start')?.runtime||row?.runtime||''
    const target={titleOnly:liveId(step)!==id,step:step as StoredToolStep,sequence:calls as StoredToolStep[],slot:calls.indexOf(step),runtime}
    if(!step.callId||step.outbound)return target
    if(calls.filter(e=>e.callId===step.callId).length!==1)return
    const results=ring.filter((e):e is Extract<ActivityEvent,{kind:'tool-result'}>=>e.kind==='tool-result'&&e.callId===step.callId&&e.seq>step.seq)
    if(!results.length)return target
    if(results.length!==1)return
    const {output,isError,outputTruncated,resultHash}=results[0]!
    return {...target,step:{...step,output,isError,outputTruncated,resultHash}}
  }
  async handle(req:Request,opts:ConsoleServerOptions,mode:boolean){
    const panel=new URL(req.url).pathname==='/api/current-tool'
    const signature=req.headers.get('x-owner-action')
    if(signature!==null&&(mode||panel||new URL(req.url).pathname!=='/api/tool-detail'))return reply(403)
    if(mode&&req.method==='GET')return reply(200,this.current())
    if(req.method!=='POST'||req.headers.get('x-owner')!=='1'||req.headers.get('sec-fetch-site')!=='same-origin'||
      req.headers.get('content-type')!=='application/json'||!req.headers.get('origin'))return reply(403)
    try{
      if(new URL(req.headers.get('origin')!).host!==req.headers.get('host'))return reply(403)
      const n=Number(req.headers.get('content-length'))
      if(!n||n>1024)return reply(400)
      const raw=await req.text()
      if(signature!==null&&Buffer.byteLength(raw)!==n)return reply(400)
      const signed=signature!==null?this.owner.verify(signature,raw):undefined
      if(signature!==null&&!signed)return reply(403)
      const parsed=JSON.parse(raw)
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||
         Object.keys(parsed).length!==(mode||panel?2:4)|| (raw.match(/"\s*:/g)?.length??0)!==(mode||panel?2:4))return reply(400)
      const {revision,enabled,peer,turnId,detailId}=parsed as Record<string,unknown>
      if(revision!==this.revision)return reply(409)
      if(mode){
        if(typeof enabled!=='boolean')return reply(400)
        const tmp=this.file+'.'+nonce()
        mkdirSync(dirname(this.file),{recursive:true,mode:0o700})
        writeFileSync(tmp,enabled?'detailed\n':'standard\n',{mode:0o600,flag:'wx'})
        renameSync(tmp,this.file)
        this.revision=nonce()
        const next=this.current()
        for(const fn of this.listeners)try{fn(next)}catch{}
        return reply(200,next)
      }
      if(panel){
        if(!this.current().enabled||typeof peer!=='string'||!NAME_RE.test(peer)||req.headers.get('x-iapeer-peer')!==peer)return reply(403)
        const s=opts.activity?.summarySnapshot().find(s=>s.peer===peer)
        if(!s?.busy||!s.tool||!s.since||!s.label||!tools.has(s.tool)||restricted(s.label)||/[\r\n\0]/.test(s.label)||Buffer.byteLength(s.label)>512)return reply(404)
        return reply(200,{peer,revision,tool:s.tool,label:s.label,since:s.since})
      }
      if(!this.current().enabled||typeof peer!=='string'||!NAME_RE.test(peer)||req.headers.get('x-iapeer-peer')!==peer||
        typeof turnId!=='string'||!turnId.startsWith(peer+':')||typeof detailId!=='string'||!/^[a-f0-9]{32}$/.test(detailId))return reply(403)
      if(signed){
        if(peer==='iapeer-system')return reply(403)
        const msg=this.message(opts,peer,turnId,detailId)
        if(msg){
          const {party,runtime,body,truncated}=msg
          if(!party||party==='iapeer-system'||!NAME_RE.test(party))return reply(403)
          const base={peer,turnId,detailId,revision,tool:'IAP',...(msg.verified?{verifiedIap:true}:{})}
          if(!['codex','claude','opencode'].includes(runtime))return signed({...base,unavailable:'missing'},party)
          if(msg.step?.ambiguousCall)return signed({...base,unavailable:'ambiguous'},party)
          if(typeof body==='string'&&!truncated)
            return signed({...base,source:runtime,input:msg.step?body:messageBody(body)},party)
          // A bounded ledger may have discarded an outbound body. Only
          // recover from a uniquely committed native receipt in that case.
          if(msg.step?.sourceHash){
            const result=await primary(this.env,peer,{owner:true,step:msg.step,sequence:[msg.step],slot:0,runtime},null,req.signal)
            if(!this.current().enabled||revision!==this.revision||req.signal.aborted)return reply(409)
            const fresh=this.message(opts,peer,turnId,detailId)
            if(!fresh||fresh.party!==party||fresh.step?.sourceHash!==msg.step.sourceHash)return reply(404)
            if(!('source' in result))return signed({...base,...result},party)
            if(result.recipient!==party)return reply(403)
            const text=result.input&&JSON.parse(result.input).arguments?.message
            if(typeof text==='string')return signed({...base,source:runtime,input:text},party)
          }
          return signed({...base,unavailable:truncated?'incomplete':'missing'},party)
        }
      }
      const target=this.find(opts,peer,turnId,detailId)
      if(!target||!signed&&(target.titleOnly||['Action','Web'].includes(target.step.tool)||!eligible(target.step)))return reply(404)
      if(signed){
        const {step}=target
        const receipt=step.outbound&&step.tool==='IAP'
        const dest=receipt?step.label?.split(' · ')[0]:''
        if(peer==='iapeer-system'||receipt&&(!dest||!NAME_RE.test(dest)))return reply(403)
        const tool=receipt?'IAP':eligible(step)?step.tool:'Tool'
        const base={peer,turnId,detailId,revision,tool,...(receipt?{verifiedIap:true}:{})}
        const result=step.ambiguousCall?{unavailable:'ambiguous'}:
          await primary(this.env,peer,{...target,owner:true},null,req.signal)
        if(!this.current().enabled||revision!==this.revision||req.signal.aborted)return reply(409)
        const fresh=this.find(opts,peer,turnId,detailId)
        if(!fresh||fresh.runtime!==target.runtime||fresh.step.sourceHash!==step.sourceHash||
          fresh.step.ambiguousCall&&!step.ambiguousCall)return reply(404)
        if(!('source' in result))return signed({...base,...result},dest)
        const {recipient,...payload}=result
        if((recipient||'')!==dest)return reply(403)
        if(tool!==step.tool){
          payload.input=JSON.stringify({tool:step.tool,input:payload.input},null,2)
          delete payload.inputUnavailable
        }
        return signed({...base,...payload,outcome:status(step.outcome)},recipient)
      }
      const {step}=target
      // An OpenCode compaction is internal context, not a tool result.
      if(target.runtime==='opencode'&&step.label==='context compacted'&&step.tool==='compact')
        return reply(200,{peer,turnId,detailId,revision,tool:step.tool,unavailable:'restricted'})
      if(step.ambiguousCall)return reply(200,{peer,turnId,detailId,revision,tool:step.tool,unavailable:'ambiguous'})
      const lower=['bash','read','edit','write','grep','glob'].includes(step.tool)
      // A filename-only record cannot bind a diff. Preserve the existing
      // filtered names in Detailed but never look up changes by basename.
      const native=supported(target.runtime,step.tool)&&(step.tool!=='Patch'||!!step.sourceHash)
      // Legacy exact records already have the paired data. Do not rescan
      // every session to reproduce fields the web ledger already owns.
      const needReplay=step.sourceHash||step.input===undefined||step.output===undefined
      if(lower||(native&&needReplay)){
        const result=await primary(this.env,peer,target,null,req.signal)
        if(!this.current().enabled||revision!==this.revision||req.signal.aborted)return reply(409)
        const fresh=this.find(opts,peer,turnId,detailId)
        if(!fresh||fresh.step.ambiguousCall||!eligible(fresh.step)||fresh.runtime!==target.runtime)return reply(404)
        // For an in-flight invocation, the producer has not written a
        // result yet. Reveal only the bound request; never join by time.
        const partial=step.input!==undefined&&(step.inputTruncated||step.outputTruncated||
          (step.output===undefined&&!step.outcome))
        if('source' in result||lower||step.tool==='Shell'&&!step.input||
          (step.sourceHash&&(!partial||result.unavailable!=='incomplete')))
          return reply(200,{peer,turnId,detailId,revision,tool:step.tool,...('source' in result?{outcome:status(step.outcome),completed:true}:{}),...result})
      }
      const {tool,input,output,inputTruncated,outputTruncated,isError,outcome,label}=step
      const safe=fields(input,output)
      return reply(200,{peer,turnId,detailId,revision,tool,...safe,inputTruncated,outputTruncated,isError,outcome:status(outcome),
        completed:output!==undefined||!!outcome,label:!safe.inputUnavailable&&label&&!restricted(label)?label:undefined})
    }catch{return reply(503)}
  }
}
