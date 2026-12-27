import {realpathSync} from 'node:fs'
import {codexRoot,dialogMeta,rolloutId,sessionHead} from './sessionHead.ts'
import type {DialogInterval} from './dialogBinding.ts'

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
  constructor(public session?:string,public dialog?:DialogInterval){}
  static file(path:string,dialog?:DialogInterval){
    const scope=new CodexScope(rolloutId(path),dialog)
    try{
      const head=sessionHead(path,dialog?.fileKey)
      if(head?.id)scope.session=head.id
      scope.rejected=dialog?!head?.dialog||dialog.path!==path||dialog.threadId!==head.id||
        !head.cwd||realpathSync(head.cwd)!==realpathSync(dialog.cwd):!!head&&!head.root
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
      if(!(this.dialog?dialogMeta(p):codexRoot(p))||(this.session&&id!=null&&id!==this.session))this.rejected=true
      else if(typeof id==='string')this.session=id
      return !this.rejected
    }
    if(!p||typeof p!=='object')return false
    if(this.dialog&&(p.isSidechain||p.parent_thread_id!=null||p.agent_path!=null&&p.agent_path!=='/root'))return false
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
      // association only from native context, a thread-bound usage row,
      // or a typed item on the supervisor's exact thread. An item alone
      // proves neither the start time nor which input caused the turn.
      if(o.type==='event_msg'&&(p.type==='task_complete'||p.type==='turn_aborted')){
        this.terminal=true
        this.inTask=false
      }
      else if(this.terminal)return false
      else if(!this.turn&&id&&(o.type==='turn_context'||o.type==='token_usage_record'&&p.thread_id&&p.root_turn_id===id||
        this.dialog&&o.type==='event_msg'&&p.type==='item_completed'&&p.thread_id===this.session&&p.item?.id)){
        this.turn=id
        this.inTask=true
      }
    }
    return true
  }
}
