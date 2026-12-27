import {lstatSync,readdirSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {rolloutId,sessionHead} from './sessionHead.ts'
import {externalItem} from './external.ts'
import {isSessionTransitionCommand} from './sessionTransitionGesture.ts'
import {identifier} from './mcp.ts'

// Project only lifecycle items from the PARENT journal. A child can enrich
// completion with fixed-vocabulary counts, never with a body, event, title,
// native identifier, clock, token count, call binding or disclosure handle.
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const max=4*1024*1024

function agent(path:unknown){
  if(typeof path!=='string'||path.length>38)return ''
  const slug=/^\/root\/([a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/.exec(path)?.[1]
  if(!identifier(slug)||/[a-f0-9]{8,}/.test(slug)||
    /(?:^|_)(?:sk_|pk_|gh[pousr]_|github_pat_|xox[baprs]_|akia|aiza|eyj|access_?key|api_?key|private_?key|password|passwd|secret|token|bearer|authorization|credentials?)/.test(slug))return ''
  return ' · Агент: '+slug[0]!.toUpperCase()+slug.slice(1).replaceAll('_',' ')
}

type Request={tool:'spawn_agent'|'followup_task'|'send_message';at?:number;paired?:'shown'|'failed';ambiguous?:boolean}
function failed(p:any){
  return ['error','failed','cancelled','canceled','aborted'].includes(p.status)||p.error!=null||p.failure!=null||
    p.isError===true||p.is_error===true||p.result?.isError===true||p.success===false||p.ok===false
}
// A delayed, body-free fallback has no source binding: the row on which
// it becomes visible is an output/terminal, NOT the original invocation.
const fallbacks=new WeakSet<object>()
export const helperFallback=(step:object)=>fallbacks.has(step)
function fallback({tool,at}:Request,error=false){
  const step={kind:'tool' as const,tool,at,...(error?{outcome:'failed' as const,isError:true}:{outcome:'unknown' as const})}
  fallbacks.add(step)
  return step
}

function childIndex(parent:string){
  const base=dirname(parent).replace(/\/\d{4}\/\d{2}\/\d{2}$/,'')
  const found=new Map<string,string|null>()
  let budget=8192
  function walk(dir:string,depth:number){
    for(const e of readdirSync(dir,{withFileTypes:true})){
      if(--budget<0)throw Error()
      if(e.isDirectory()&&depth&&/^\d+$/.test(e.name))walk(join(dir,e.name),depth-1)
      if(!e.isFile()||!e.name.startsWith('rollout-')||!e.name.endsWith('.jsonl'))continue
      const id=rolloutId(e.name)
      if(id)found.set(id,found.has(id)?null:join(dir,e.name))
    }
  }
  walk(base,3)
  return found
}

type Read=(path:string,maxBytes:number)=>unknown[]
function counts(parent:string,session:string,turn:string,child:string,id:string,rows:any[]){
  const p=rows[0]?.payload
  if(rows[0]?.type!=='session_meta'||p?.id!==child||p.session_id!==session||p.parent_thread_id!==session||
     !p.cwd||p.cwd!==sessionHead(parent)?.cwd||p.thread_source!=='subagent'||
     p.source?.subagent?.thread_spawn?.parent_thread_id!==session)return
  let active=false,finished=false
  const operations=new Map<string,string>()
  for(const o of rows){
    const r=o?.payload
    if(!r||r.thread_id!=null&&r.thread_id!==child||r.session_id!=null&&r.session_id!==session)continue
    if(o.type==='event_msg'&&r.type==='task_started'){
      active=r.root_turn_id===turn&&r.turn_id!==turn&&uuid.test(r.turn_id)&&id==='subagent-completed-'+r.turn_id
      continue
    }
    if(!active||r.turn_id!=null&&id!=='subagent-completed-'+r.turn_id||r.root_turn_id!=null&&r.root_turn_id!==turn)continue
    if(o.type==='event_msg'&&r.type==='task_complete'&&r.root_turn_id===turn&&id==='subagent-completed-'+r.turn_id){
      finished=true
      break
    }
    if(o.type==='response_item'&&typeof r.call_id==='string'){
      if(r.type==='custom_tool_call'&&r.name==='exec')operations.set(r.call_id,'JavaScript')
      if(r.type==='web_search_call')operations.set(r.call_id,'Web')
    }
    if(o.type!=='event_msg'||r.type!=='item_completed'||r.thread_id!==child||id!=='subagent-completed-'+r.turn_id)continue
    const i=r.item
    if(!i||typeof i.id!=='string')continue
    if(i.type==='CommandExecution'&&Array.isArray(i.command)&&!isSessionTransitionCommand(i.command.at(-1)))operations.set(i.id,'Shell')
    else if(i.type==='McpToolCall')operations.set(i.id,'MCP')
    else if(i.type==='FileChange')operations.set('patch:'+i.id,'Patch')
    else if(externalItem(i))operations.set(i.id,i.type==='Extension'&&i.kind==='web.search'?'Web':'Action')
  }
  if(!finished)return
  const total=new Map<string,number>()
  for(const name of operations.values())total.set(name,(total.get(name)??0)+1)
  return Array.from(total,([name,n])=>n===1?name:name+' ×'+n).join(', ')
}

// One directory pass, at most 16 files and 4 MiB TOTAL per displayed
// batch. No discovery for priming, previous turns or action replay.
export class HelperSummaries{
  private files?:Map<string,string|null>
  private remaining=0
  private lookups=0
  private pending=new Map<string,Request>()
  actionAt?:number
  constructor(private parent:string,private read:Read){}
  begin(){
    this.files=undefined
    this.remaining=max
    this.lookups=16
  }
  reset(){
    this.pending.clear()
    this.actionAt=undefined
  }
  // The parent emits a request, a typed lifecycle item and usually an
  // empty output. Keep only the requested operation across reader ticks.
  response(p:any,at:number|undefined,duplicate:boolean,scoped:boolean){
    const id=p.call_id
    const previous=this.pending.get(id)
    if(p.type==='function_call'&&p.namespace==='collaboration'&&
      (p.name==='spawn_agent'||p.name==='send_message'||p.name==='followup_task')){
      const request:Request={tool:p.name,at}
      this.actionAt=at
      if(!scoped||typeof id!=='string'||!id.trim()||failed(p))return [fallback(request,failed(p))]
      if(duplicate){
        if(previous&&previous.tool!==request.tool)previous.ambiguous=true
        return []
      }
      this.pending.set(id,request)
      return []
    }
    if(!previous)return
    if(p.type!=='function_call_output'){
      if(p.type==='function_call'||p.type==='custom_tool_call')previous.ambiguous=true
      return
    }
    this.pending.delete(id)
    this.actionAt=at
    const error=failed(p)||p.output!=null&&typeof p.output==='object'&&failed(p.output)||
      typeof p.output==='string'&&/^\s*(?:Error\b|Script failed\b|Failed\b|Tool (?:call failed|error)\b)/i.test(p.output)
    return previous.paired&&(!error||previous.paired==='failed')?[]:[fallback(previous,error)]
  }
  finish(){
    const rest=Array.from(this.pending.values()).filter(r=>!r.paired).map(r=>fallback(r))
    this.reset()
    return rest
  }
  project(session:string,turn:string,item:any){
    const request=this.pending.get(item.id)
    const paired=request&&!request.ambiguous&&(request.tool==='spawn_agent'?item.kind==='started':item.kind==='interacted')
    if(paired){
      request.paired=failed(item)?'failed':'shown'
      if(request.paired==='failed')return fallback(request,true)
    }
    const suffix=agent(item.agent_path)
    if(item.kind==='started')return 'Помощник · Запущен'+suffix
    if(item.kind==='interacted'){
      const verb=!paired?'Взаимодействие':request.tool==='send_message'?'Сообщение':'Дополнение'
      return 'Помощник · '+verb+suffix
    }
    if(item.kind!=='completed')return
    let detail
    try{detail=this.detail(session,turn,item.agent_thread_id,item.id)}catch{/* Missing or ambiguous evidence. */}
    return 'Помощник · Завершено'+(detail?' · '+detail:'')+suffix
  }
  private detail(session:string,turn:string,child:string,id:string){
    if(!uuid.test(child)||!uuid.test(session)||!uuid.test(turn)||child===session||--this.lookups<0)return
    if(!this.files){
      this.files=new Map()
      this.files=childIndex(this.parent)
    }
    const path=this.files.get(child)
    if(!path)return
    const st=lstatSync(path)
    if(!st.isFile()||st.nlink!==1||!st.size||st.size>this.remaining)return
    this.remaining-=st.size
    return counts(this.parent,session,turn,child,id,this.read(path,st.size))
  }
}
