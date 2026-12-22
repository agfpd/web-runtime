import {callType,externalItem,useType,resultType,safeTitle,webTitle} from './external.ts'
// Only the selected tool's payload. Never serialize a transcript row,
// assistant message, sibling block, context, reasoning or referenced file.
export type ActionFields={input?:string; output?:string; caption?:string; recipient?:string; part?:string; name?:string; terminal?:boolean}
function format(value:unknown):string|undefined{
  if(typeof value==='string')return value
  return JSON.stringify(value,null,2)
}
function values(o:any,keys:string[]){
  return Object.fromEntries(keys.filter(k=>Object.hasOwn(o,k)).map(k=>[k,o[k]]))
}
function block(o:any,type:string,id:string){
  const hits=o.message.content.filter((v:any)=>(type==='tool_use'?useType(v?.type):resultType(v?.type))&&(type==='tool_use'?v.id:v.tool_use_id)===id)
  if(hits.length!==1)throw 'incomplete'
  return hits[0]
}
function externalFields(i:any):ActionFields{
  const request=values(i,['type','kind','tool','name','query','queries','url','pattern','path','durationMs','action','arguments','parameters','params','input','command','execution','prompt','inputImages','transparentBackground'])
  const response=values(i,['status','result','results','output','error','failure','duration','exit_code','stdout','stderr','savedPath','revisedPrompt','generationId'])
  return {input:format(request),output:Object.keys(response).length?format(response):undefined,
    caption:i.kind==='web.search'||i.type==='web_search_call'?webTitle(i):undefined,terminal:true}
}
export function nativeFields(i:any):ActionFields{
  if(externalItem(i))return externalFields(i)
  if(i.type==='CommandExecution'){
    return {input:format(i.command),output:format(values(i,['cwd','process_id','parsed_cmd','source','status','aggregated_output','exit_code','duration','stdout','stderr','error'])),terminal:true}
  }
  if(i.type==='FileChange'){
    return {input:format(i.changes),output:format(values(i,['status','stdout','stderr','error','duration'])),terminal:true}
  }
  const recipient=i.server==='iapeer'&&i.tool==='send_to_peer'?i.arguments?.personality:undefined
  return {caption:i.server==='cua_repl'&&i.tool==='js'?safeTitle(i.arguments?.title):undefined,
    input:format(values(i,['server','tool','arguments','readOnlyHint','appName','actionName','pluginId','environmentId'])),recipient,
    output:format(values(i,['status','result','error','duration'])),terminal:true}
}
export function actionInput(runtime:string,o:any,id:string,tool:string):ActionFields{
  if(runtime==='codex'){
    const p=o.payload
    if(o.type==='response_item'&&callType(p.type)&&!['function_call','custom_tool_call'].includes(p.type)){
      if(!['local_shell_call','tool_search_call','image_generation_call'].includes(p.type))return {...externalFields(p),name:p.type,terminal:!p.call_id||!!p.status}
      const request=values(p,['action','arguments','input','query','prompt','execution'])
      const response=values(p,['status','output','result','results','error','revised_prompt','failure'])
      return {input:Object.keys(request).length?format(request):undefined,output:Object.keys(response).length?format(response):undefined,terminal:!!p.status,name:p.type}
    }
    if(o.type!=='response_item'||!['function_call','custom_tool_call'].includes(p.type)||p.call_id!==id)throw 'incomplete'
    if(p.name==='mcp__iapeer__send_to_peer'||p.namespace==='mcp__iapeer'&&p.name==='send_to_peer')throw 'incomplete'
    const input=p.type==='function_call'?p.arguments:p.input
    let caption:string|undefined
    if(p.namespace==='mcp__cua_repl'&&p.name==='js')try{caption=safeTitle(JSON.parse(input).title)}catch{}
    return {caption,input:p.namespace||p.name!==tool?format(values(p,['namespace','name','arguments','input'])):format(input),name:p.type}
  }
  if(runtime==='claude'){
    const b=block(o,'tool_use',id)
    return {input:format(b.name===tool?b.input:values(b,['name','input']))}
  }
  const props=o.properties
  const part=props?.part
  if(part?.type!=='tool'&&!(tool==='Action'&&part?.state&&part.callID))throw 'incomplete'
  return {input:format(part.tool===tool?part.state.input:{tool:part.tool,input:part.state.input}),part:part.id,name:part.tool}
}
export function actionResult(a:ActionFields,runtime:string,o:any,id:string){
  if(runtime==='codex'){
    if(o.type!=='response_item'||o.payload.type!==a.name+'_output'||o.payload.call_id!==id)throw 'incomplete'
    const result=format(['function_call','custom_tool_call'].includes(a.name??'')?o.payload.output:values(o.payload,['status','result','results','output','error']))
    a.output=a.output===undefined?result:format({execution:a.output,result})
  }else if(runtime==='claude'){
    a.output=format(block(o,'tool_result',id).content)
  }else{
    const part=o.properties?.part
    if(!part||part.id!==a.part||part.tool!==a.name)throw 'incomplete'
    const st=part.state
    a.output=format(values(st,['status','title','time','output','error','metadata','attachments','input']))
  }
  a.terminal=true
}
