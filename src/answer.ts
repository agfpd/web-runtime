import {createHash} from 'node:crypto'
import type {StoredComment} from './history.ts'

// An internal correction, not an additional message or a source of display
// text. This proof only survives between a reader and its own accumulator.
export type Confirmation = {kind:'confirm-final'; at?:number; digest:string}
const hash = (text:string) => createHash('sha256').update(text,'utf16le').digest('hex')
export function candidate(s:StoredComment){
  return !s.phase && !s.textTruncated && s.text.trim() ? hash(s.text) : undefined
}

// A model-context message alone is NOT a display carrier. A terminal alone
// is NOT a final answer. Some Codex versions omit phase on the public event;
// require all three records from one owned task, in either order for the
// two message records. Never infer from position or a prefix of a long text.
export class CodexAnswer {
  private spoken?: {id?:string; digest:string}
  private final?: {id?:string; digest:string}
  private turn?: string
  reset(turn?:string){
    this.turn=turn
    this.spoken=this.final=undefined
  }
  observe(o:any,turn:string|undefined,at:number|undefined,s?:StoredComment):Confirmation|undefined {
    if(!this.turn || this.turn!==turn)return
    const p=o.payload
    if(o.type==='response_item'&&p.type==='message'&&p.role==='assistant'){
      this.final=undefined
      if(p.phase==='final_answer'&&Array.isArray(p.content)&&p.content.every((c:any)=>c?.type==='output_text'&&typeof c.text==='string')){
        const text=p.content.map((c:any)=>c.text).join('\n')
        if(text.trim())this.final={id:p.id,digest:hash(text)}
      }
      return
    }
    if(o.type!=='event_msg')return
    if(p.type==='agent_message'||p.type==='item_completed'&&p.item?.type==='AgentMessage'){
      const digest=s&&candidate(s)
      this.spoken=digest?{id:p.item?.id,digest}:undefined
    }
    if(p.type==='error'||p.type==='turn_aborted')this.reset()
    if(p.type!=='task_complete')return
    const {spoken,final}=this
    this.reset()
    if(!spoken || !final || p.error!=null || p.turn_id!==turn || spoken.digest!==final.digest ||
       spoken.id!=null&&final.id!=null&&spoken.id!==final.id ||
       typeof p.last_agent_message!=='string' || hash(p.last_agent_message)!==spoken.digest)return
    return {kind:'confirm-final',at,digest:spoken.digest}
  }
}
