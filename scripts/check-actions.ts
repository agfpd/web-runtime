// Read-only drift check for Codex rollouts. Unknown item containers count
// against coverage, even when no UI parser knows their spelling. Never print
// provider values, event names, paths, messages or exception bodies.
import {createReadStream} from 'node:fs'
import {createInterface} from 'node:readline'
import {nativeParser} from '../src/activity.ts'
import {CodexScope} from '../src/codexScope.ts'
import {AssessmentTrace} from '../src/assessment.ts'
import {isSessionTransitionCommand} from '../src/sessionTransitionGesture.ts'

const count={files:0,cards:0,paired:0,internal:0,foreign:0,transition:0,duplicate:0,unclassified:0,unreadable:0}
const excluded=new Set(['UserMessage','AgentMessage','Reasoning','ContextCompaction','SubAgentActivity','Plan'])
for(const file of process.argv.slice(2)){
  const trace=new AssessmentTrace(),scope=CodexScope.file(file)
  const parse=nativeParser('codex',undefined,trace,undefined,scope)!
  const requests=new Set<string>(),seen=new Set<string>()
  let turn:string|undefined
  try{
    for await(const line of createInterface({input:createReadStream(file),crlfDelay:Infinity})){
      if(!line.trim())continue
      const o=JSON.parse(line),p=o.payload??{},i=p.item
      const steps=parse(o).filter(e=>e.kind==='tool')
      if(scope.started){turn=scope.turn;requests.clear();seen.clear()}
      const completed=o.type==='event_msg'&&p.type==='item_completed'
      const request=o.type==='response_item'&&typeof p.type==='string'&&p.type.endsWith('_call')
      if(!completed&&!request)continue
      if(!scope.accepted){count.foreign++;continue}
      if(request&&typeof p.call_id==='string')requests.add(p.call_id)
      if(trace.suppress(p.turn_id??turn)||completed&&excluded.has(i?.type)){count.internal++;continue}
      if(completed){
        if(!turn||turn!==p.turn_id||p.thread_id!==trace.session){count.foreign++;continue}
        if(seen.has(i?.id)){count.duplicate++;continue}
        if(i?.id)seen.add(i.id)
        if(requests.has(i?.id)&&(i.type!=='FileChange'||!steps.length)){count.paired++;continue}
        if(i?.type==='CommandExecution'&&Array.isArray(i.command)&&isSessionTransitionCommand(i.command.at(-1))){count.transition++;continue}
      }
      if(steps.length===1)count.cards++
      else count.unclassified++
    }
    count.files++
  }catch{count.unreadable++}
}
console.log(JSON.stringify(count))
if(!count.files||count.unclassified||count.unreadable)process.exitCode=1
