import {codexRoot,rolloutId,sessionHead} from './sessionHead.ts'

// One fence for reader, catch-up, inbound cause, limits and action replay.
// Explicit ownership always wins over proximity. Legacy response items and
// token_count have no IDs at all; their enclosing root rollout is essential.
export class CodexScope {
  turn?:string
  inTask=false
  timestamp?:string
  terminal=false
  started=false
  accepted=false
  private rejected=false
  constructor(public session?:string){}
  static file(path:string){
    const scope=new CodexScope(rolloutId(path))
    try{
      const head=sessionHead(path)
      if(head?.id)scope.session=head.id
      scope.rejected=!!head&&!head.root
    }catch{scope.rejected=true}
    return scope
  }
  accept(o:any){
    this.accepted=this.observe(o)
    if(this.accepted&&typeof o.timestamp==='string')this.timestamp=o.timestamp
    return this.accepted
  }
  private observe(o:any):boolean{
    this.started=false
    if(this.rejected||!o||o.isSidechain)return false
    const p=o.payload
    if(o.type==='session_meta'){
      const id=p?.id??p?.session_id
      if(!codexRoot(p)||(this.session&&id!=null&&id!==this.session))this.rejected=true
      else if(typeof id==='string')this.session=id
      return !this.rejected
    }
    if(!p||typeof p!=='object')return false
    if((p.thread_id!=null&&p.thread_id!==this.session)||
       (p.session_id!=null&&p.session_id!==this.session))return false
    const id=p.turn_id
    if(id!=null&&(typeof id!=='string'||!id))return false
    const start=o.type==='event_msg'&&p.type==='task_started'
    if(p.root_turn_id!=null&&p.root_turn_id!==(id??(!start&&this.turn)))return false
    if(start){
      this.started=this.terminal||!id||id!==this.turn
      this.turn=id
      this.inTask=true
      this.terminal=false
    }else{
      if(this.turn&&id!=null&&id!==this.turn)return false
      // A bounded tail may begin in the middle of a long turn. Restore
      // association only from native context or a thread-bound usage row.
      if(o.type==='event_msg'&&(p.type==='task_complete'||p.type==='turn_aborted')){
        this.terminal=true
        this.inTask=false
      }
      else if(this.terminal)return false
      else if(!this.turn&&id&&(o.type==='turn_context'||o.type==='token_usage_record'&&p.thread_id&&p.root_turn_id===id)){
        this.turn=id
        this.inTask=true
      }
    }
    return true
  }
}
