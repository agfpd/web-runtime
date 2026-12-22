import type {StoredTurn,StoredToolStep} from './history.ts'
import type {McpNames} from './mcp.ts'
import type {Extra} from './external.ts'

type Entry={hash:string;extra?:StoredToolStep}
type Metadata=McpNames&Extra&{group?:Entry[]}
export type NameIndex=Map<string,Metadata>

// Keep only identifiers and commitments. No request, result, title, URL,
// transcript ID, event body or sibling message is cached with the index.
export class Timeline{
  private groups=new Map<string,Entry[]>()
  private pending=new Map<string,StoredToolStep>()
  constructor(readonly titles:NameIndex){}
  record(group:string|undefined,e:StoredToolStep&{callId?:string}){
    const hash=e.sourceHash!
    const {mcpServer,mcpTool,appName,actionName,actionKinds,caption,webAction}=e
    const meta:Metadata={mcpServer,mcpTool,appName,actionName,actionKinds,caption,webAction}
    if(group){
      let g=this.groups.get(group)
      if(!g)this.groups.set(group,g=[])
      meta.group=g
      const row:Entry={hash}
      if(e.tool==='Web'||e.tool==='Action'){
        row.extra={tool:e.tool,at:e.at,sourceHash:hash,outcome:e.outcome,isError:e.isError,webAction,actionName,caption}
        if(e.callId)this.pending.set(e.callId,row.extra)
      }
      g.push(row)
    }
    this.titles.set(hash,meta)
  }
  result(id:string,hash?:string,failed?:boolean){
    const s=this.pending.get(id)
    if(s){s.resultHash=hash;if(failed)s.isError=true}
  }
}

// Never match on timestamp, peer alone or the most recent session. A group
// belongs to this ledger turn only if every old action binds in source order.
export function additions(t:StoredTurn,index?:NameIndex){
  const slots=new Map<number,StoredToolStep[]>()
  if(!index||t.actionsIndexed)return slots
  const known=new Map<string,number>(),groups=new Set<Entry[]>()
  for(const [i,s] of t.steps.entries()){
    if(s.kind==='text'||s.kind==='inbound'||!s.sourceHash)continue
    if(known.has(s.sourceHash))return slots
    known.set(s.sourceHash,i)
    const g=index.get(s.sourceHash)?.group
    if(g)groups.add(g)
  }
  for(const g of groups){
    const positions=g.filter(r=>!r.extra).map(r=>known.get(r.hash)??-1)
    if(!positions.length||positions.some((x,i)=>x<0||i>0&&x<=positions[i-1]!))continue
    let slot=positions[0]!
    for(const r of g){
      const i=known.get(r.hash)
      if(i!==undefined){slot=i+1;continue}
      if(!r.extra)continue
      const step=r.extra
      // Keep comments and inbound envelopes at their own recorded times.
      while(slot<t.steps.length){
        const next=t.steps[slot]!
        if(next.kind!=='text'&&next.kind!=='inbound')break
        if(!step.at||!next.at||next.at>step.at)break
        slot++
      }
      const list=slots.get(slot)??[]
      list.push(step);slots.set(slot,list)
    }
  }
  return slots
}
