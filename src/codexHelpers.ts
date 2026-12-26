import {lstatSync,readdirSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {rolloutId,sessionHead} from './sessionHead.ts'
import {externalItem} from './external.ts'
import {isSessionTransitionCommand} from './sessionTransitionGesture.ts'

// Project only lifecycle items from the PARENT journal. A child can enrich
// completion with fixed-vocabulary counts, never with a body, event, title,
// native identifier, clock, token count, call binding or disclosure handle.
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const max=4*1024*1024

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
  constructor(private parent:string,private read:Read){}
  begin(){
    this.files=undefined
    this.remaining=max
    this.lookups=16
  }
  project(session:string,turn:string,item:any){
    if(item.kind==='started')return 'Помощник · Запущен'
    if(item.kind!=='completed')return
    let detail
    try{detail=this.detail(session,turn,item.agent_thread_id,item.id)}catch{/* Missing or ambiguous evidence. */}
    return 'Помощник · Завершено'+(detail?' · '+detail:'')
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
