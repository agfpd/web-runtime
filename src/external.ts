// Action envelopes only. Neither arbitrary transcript objects nor model text
// are candidates for display, even on the signed owner route.
import {identifier} from './mcp.ts'
export const webActions=['search','openPage','findInPage','other']
export function webKind(action:any){
  return action?.type==='open_page'?'openPage':action?.type==='find_in_page'?'findInPage':
      webActions.includes(action?.type)?action.type as string:'other'
}
export function externalType(type:unknown):type is string {
  return typeof type==='string'&&!!type&&!/(reasoning|thinking|analysis|^system|developer|instruction|context|compaction|metadata|^(?:Agent|User)?Message$|SubAgentActivity|telemetry|token_usage|session_meta|internal|protocol|approval|heartbeat|progress|trace|assessment|^(?:Plan|TokenCount|TurnStarted|TurnComplete|Status|Hook|Lifecycle|Compaction|Usage))/i.test(type)
}
export function callType(type:unknown){
  return externalType(type)&&/^[a-zA-Z0-9_.-]+_call$/.test(type)
}
export function useType(type:unknown){
  return externalType(type)&&/^(?:[a-zA-Z0-9_.-]+_)?tool_use$/.test(type)
}
export function resultType(type:unknown){
  return externalType(type)&&/^(?:[a-zA-Z0-9_.-]+_)?tool_result$/.test(type)
}
export function externalItem(i:any){
  if(!externalType(i?.type))return false
  if(i.type==='Extension')return externalType(i.kind)
  if(['CommandExecution','FileChange','McpToolCall'].includes(i.type))return false
  return i.type==='ImageView'||/(ToolCall|Action|Execution|Invocation|Operation)$/.test(i.type)||
    (typeof i.id==='string'&&i.id.startsWith('exec-')&&['input','arguments','action','result','output','results','command'].some(k=>Object.hasOwn(i,k)))
}
export function externalStep(item:any,name:string,web=false){
  const failed=item.status==='failed'||item.status==='error'||item.failure!=null||item.error!=null||item.result?.isError===true
  return {kind:'tool' as const,...(web?{tool:'Web',webAction:webKind(item.action),...(webTitle(item)?{caption:true as const}:{})}:
    {tool:'Action',...(identifier(name)?{actionName:name}:{})}),
    outcome:failed?'failed' as const:(web&&item.status==null&&Array.isArray(item.results))||['completed','success'].includes(item.status)?'finished' as const:'unknown' as const,
    ...(failed?{isError:true}:{})}
}

export type Extra={webAction?:string;actionName?:string;appName?:string;actionKinds?:string[];caption?:true}
export function kinds(tool:string,list:unknown):Extra{
  const allowed=tool==='Shell'?['read','search','list_files']:tool==='Patch'?['add','update','delete']:[]
  const actionKinds=Array.isArray(list)?Array.from(new Set<string>(list.filter(x=>allowed.includes(x)))):[]
  return actionKinds.length?{actionKinds}:{}
}
export function app(item:any):Extra{
  return {...(identifier(item.appName)?{appName:item.appName}:{}),
    ...(identifier(item.actionName)?{actionName:item.actionName}:{}),
    ...(item.server==='cua_repl'&&item.tool==='js'&&safeTitle(item.arguments?.title)?{caption:true}:{})}
}
export function safeTitle(x:unknown):string|undefined{
  if(typeof x==='string'&&x.trim()&&x.length<=512&&!/[\x00-\x1f\u202a-\u202e\u2066-\u2069{};`]|=>|\b(?:await|eval|function|console\.|tools\.)/i.test(x))return x
}
// Only the signed caption uses this projection. Full disclosure reads
// the unmodified action (including the original URL) from the journal.
function site(value:unknown){
  if(typeof value!=='string')return ''
  try{
    const url=new URL(value)
    if(!['http:','https:'].includes(url.protocol))return ''
    const host=url.hostname
    return host.length>32?host.slice(0,8)+'…'+host.slice(-23):host
  }catch{return ''}
}
function hint(value:unknown){
  if(typeof value!=='string')return ''
  return value.replace(/https?:\/\/[^\s]+/gi,site).replace(/\s+/g,' ').trim()
}
export function webTitle(i:any){
  const a=i?.action
  const parts=[site(a?.url),hint(a?.pattern),hint(a?.query)]
  if(Array.isArray(a?.queries))for(const q of a.queries)parts.push(hint(q))
  return parts.filter(Boolean).join(' · ')||hint(i.query)||undefined
}
