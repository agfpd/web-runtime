import {createHmac, randomBytes} from 'node:crypto'
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {historyFilePath, type StoredTurn, type StoredToolStep} from './history.ts'
import type {ActivityEvent} from './activity.ts'
import type {ConsoleServerOptions} from './server.ts'
import {primary,supported,type Target} from './primary.ts'
import {NAME_RE} from './constants.ts'

const nonce=()=>randomBytes(16).toString('hex')
const reply=(status:number, body:unknown={ok:false})=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}})
const tools=new Set(['Shell','Read','Bash','exec_command','exec','Patch','Computer Use','js','shell','Edit','Write','Grep','Glob','apply_patch','write_stdin','bash','read','edit','write','grep','glob'])
// Only inert expressions and explicit single native invocations in JS wrappers.
// Never evaluate or follow helper references. A command is data, not an instruction.
function simpleScript(raw:string):boolean{
  let code=raw.trim()
  if(code.startsWith('{')){
    try{code=JSON.parse(code).code.trim()}catch{return false}
  }
  if(/^text\([0-9 +*/.-]+\);?$/.test(code))return true
  const arg=/^(?:text\()?await tools\.exec_command\((\{[\s\S]*\})\)\)?;?$/.exec(code)?.[1]
  if(!arg)return false
  try{
    const input=JSON.parse(arg.replace(/([{,]\s*)(cmd|workdir|yield_time_ms|max_output_tokens)\s*:/g,'$1"$2":'))
    return typeof input.cmd==='string'
  }catch{return false}
}
const internal=/(?:<\/?(?:iap|system|developer|analysis|reasoning|originalEnvelope)\b|originalEnvelope|(?:^|[^a-z])iapeer(?:[^a-z]|$)|send_to_peer|mcp__iapeer|delivery-acceptance|system[_ -]?(prompt|instructions)|developer[_ -]?message|\.iapeer\/|IAPEER\.md|\bAGENTS\.md|\brole["']?\s*:\s*["'](?:developer|system)|\b(?:codex|claude)\/sessions)/i
function eligible(s:StoredToolStep){
  if(s.outbound||internal.test(s.tool)||s.tool==='IAP'||(!tools.has(s.tool)&&!/^[A-Za-z0-9_.:/-]{1,128}$/.test(s.tool)))return false
  if([s.input,s.output,s.label].some(x=>x!==undefined&&(typeof x!=='string'||internal.test(x))))return false
  if(s.tool==='exec'||s.tool==='js')return !s.inputTruncated && simpleScript(s.input||'')
  return true
}
type Mode={enabled:boolean,revision:string}
type LiveTool=Extract<ActivityEvent,{kind:'tool'}>
export class ToolDetails{
  private readonly file:string
  private readonly key=randomBytes(32)
  private revision=nonce()
  private listeners=new Set<(mode:Mode)=>void>()
  constructor(private env:NodeJS.ProcessEnv){
    this.file=join(dirname(historyFilePath(env)),'tool-mode')
  }
  private current():Mode{
    let enabled=false
    try{enabled=readFileSync(this.file,'utf8')==='detailed\n'}catch{}
    return {enabled,revision:this.revision}
  }
  listen(fn:(mode:Mode)=>void){
    this.listeners.add(fn)
    fn(this.current())
    return ()=>this.listeners.delete(fn)
  }
  private id(peer:string,turn:string,index:string,s:StoredToolStep){
    return createHmac('sha256',this.key).update(JSON.stringify([peer,turn,index,s])).digest('hex').slice(0,32)
  }
  private project(s:StoredToolStep,peer:string,turn:string,index:string){
    const {input,output,label}=s
    // Project by allowlist: additions to the source format are never public by default.
    const row:Record<string,unknown>={}
    for(const key of ['peer','ts','seq','turnId','callId','kind','at','tool','outcome','outbound','inputTruncated','outputTruncated','isError']){
      if(Object.hasOwn(s,key))row[key]=(s as unknown as Record<string,unknown>)[key]
    }
    if(s.outbound && s.tool==='IAP')return {...row,input,label}
    if(s.tool==='Computer Use' && label && !internal.test(label))row.label=label
    return {...row,completed:output!==undefined,scriptCompleted:output?.startsWith('Script completed\n'),
      ...(eligible(s)?{detailId:this.id(peer,turn,index,s)}:{})}
  }
  history(t:StoredTurn){
    return {...t,steps:t.steps.map((s,i)=>s.kind==='text'||s.kind==='inbound'?s:this.project(s,t.peer,t.id,'h'+i))}
  }
  event(e:ActivityEvent){
    if(e.kind==='tool')return this.project(e,e.peer,e.turnId,'l'+e.seq+':'+(e.callId||''))
    if(e.kind==='tool-result'){
      const {output,peer,ts,seq,turnId,callId,kind,outputTruncated,isError}=e
      const r={peer,ts,seq,turnId,callId,kind,outputTruncated,isError}
      return {...r,completed:true,scriptCompleted:output?.startsWith('Script completed\n')}
    }
    return e
  }
  private find(opts:ConsoleServerOptions,peer:string,turn:string,id:string):Target|undefined{
    // Read the original record only. No second history, no transcript or file API.
    const row=opts.turns?.getTurn?.(peer,turn)??opts.turns?.query({peer,limit:500}).find(t=>t.peer===peer&&t.id===turn)
    const h=row?.steps.find((s,i)=>s.kind!=='text'&&s.kind!=='inbound'&&this.id(peer,turn,'h'+i,s)===id)
    if(row&&h&&h.kind!=='text'&&h.kind!=='inbound'){
      const sequence=row.steps.filter((s):s is StoredToolStep=>s.kind!=='text'&&s.kind!=='inbound')
      return {step:h,sequence,slot:sequence.indexOf(h),runtime:row.runtime}
    }
    if(!opts.activity)return
    const ring:ActivityEvent[]=[]
    const collect=(e:ActivityEvent)=>{if(e.peer===peer&&e.turnId===turn)ring.push(e)}
    if(opts.activity.detailEvents)opts.activity.detailEvents(peer).forEach(collect)
    else opts.activity.subscribe(peer,collect)() // replay-only adapters
    const calls=ring.filter((e):e is LiveTool=>e.kind==='tool')
    const step=calls.find(e=>this.id(peer,turn,'l'+e.seq+':'+(e.callId||''),e)===id)
    if(!step)return
    const runtime=ring.find(e=>e.kind==='turn-start')?.runtime||row?.runtime||''
    const target={step:step as StoredToolStep,sequence:calls as StoredToolStep[],slot:calls.indexOf(step),runtime}
    if(!step.callId)return target
    if(calls.filter(e=>e.callId===step.callId).length!==1)return
    const results=ring.filter((e):e is Extract<ActivityEvent,{kind:'tool-result'}>=>e.kind==='tool-result'&&e.callId===step.callId&&e.seq>step.seq)
    if(!results.length)return target
    if(results.length!==1)return
    const {output,isError,outputTruncated}=results[0]!
    return {...target,step:{...step,output,isError,outputTruncated}}
  }
  async handle(req:Request,opts:ConsoleServerOptions,mode:boolean){
    const panel=new URL(req.url).pathname==='/api/current-tool'
    if(mode&&req.method==='GET')return reply(200,this.current())
    if(req.method!=='POST'||req.headers.get('x-owner')!=='1'||req.headers.get('sec-fetch-site')!=='same-origin'||
      req.headers.get('content-type')!=='application/json'||!req.headers.get('origin'))return reply(403)
    try{
      if(new URL(req.headers.get('origin')!).host!==req.headers.get('host'))return reply(403)
      const n=Number(req.headers.get('content-length'))
      if(!n||n>1024)return reply(400)
      const raw=await req.text()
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
        if(!s?.busy||!s.tool||!s.since||!s.label||!tools.has(s.tool)||internal.test(s.label)||/[\r\n\0]/.test(s.label)||Buffer.byteLength(s.label)>512)return reply(404)
        return reply(200,{peer,revision,tool:s.tool,label:s.label,since:s.since})
      }
      if(!this.current().enabled||typeof peer!=='string'||!NAME_RE.test(peer)||req.headers.get('x-iapeer-peer')!==peer||
        typeof turnId!=='string'||!turnId.startsWith(peer+':')||typeof detailId!=='string'||!/^[a-f0-9]{32}$/.test(detailId))return reply(403)
      const target=this.find(opts,peer,turnId,detailId)
      if(!target||!eligible(target.step))return reply(404)
      const {step}=target
      const lower=['bash','read','edit','write','grep','glob'].includes(step.tool)
      const native=supported(target.runtime,step.tool)
      // Legacy exact records already have the paired data. Do not rescan
      // every session to reproduce fields the web ledger already owns.
      const needReplay=step.sourceHash||step.input===undefined||step.output===undefined
      if(lower||(native&&needReplay)){
        const result=await primary(this.env,peer,target,internal,req.signal)
        if(!this.current().enabled||revision!==this.revision||req.signal.aborted)return reply(409)
        const fresh=this.find(opts,peer,turnId,detailId)
        if(!fresh||!eligible(fresh.step)||fresh.runtime!==target.runtime)return reply(404)
        // For an in-flight invocation, the producer has not written a
        // result yet. Reveal only the bound request; never join by time.
        const partial=step.input!==undefined&&(step.inputTruncated||step.outputTruncated||
          (step.output===undefined&&!step.outcome))
        if('source' in result||lower||step.tool==='Shell'&&!step.input||
          (step.sourceHash&&(!partial||result.unavailable!=='incomplete')))
          return reply(200,{peer,turnId,detailId,revision,tool:step.tool,...('source' in result?{outcome:step.outcome,completed:true}:{}),...result})
      }
      const {tool,input,output,inputTruncated,outputTruncated,isError,outcome,label}=step
      return reply(200,{peer,turnId,detailId,revision,tool,input,output,inputTruncated,outputTruncated,isError,outcome,label})
    }catch{return reply(503)}
  }
}
