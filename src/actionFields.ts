// Only the selected tool's payload. Never serialize a transcript row,
// assistant message, sibling block, context, reasoning or referenced file.
export type ActionFields={input?:string; output?:string; recipient?:string; part?:string; name?:string; terminal?:boolean}
function format(value:unknown):string|undefined{
  if(typeof value==='string')return value
  return JSON.stringify(value,null,2)
}
function values(o:any,keys:string[]){
  return Object.fromEntries(keys.filter(k=>Object.hasOwn(o,k)).map(k=>[k,o[k]]))
}
function block(o:any,type:string,id:string){
  const hits=o.message.content.filter((v:any)=>v?.type===type&&(type==='tool_use'?v.id:v.tool_use_id)===id)
  if(hits.length!==1)throw 'incomplete'
  return hits[0]
}
export function nativeFields(i:any):ActionFields{
  if(i.type==='CommandExecution'){
    return {input:format(i.command),output:format(values(i,['cwd','process_id','parsed_cmd','source','status','aggregated_output','exit_code','duration','stdout','stderr','error'])),terminal:true}
  }
  if(i.type==='FileChange'){
    return {input:format(i.changes),output:format(values(i,['status','stdout','stderr','error','duration'])),terminal:true}
  }
  const recipient=i.server==='iapeer'&&i.tool==='send_to_peer'?i.arguments?.personality:undefined
  return {input:format(values(i,['server','tool','arguments','readOnlyHint'])),recipient,
    output:format(values(i,['status','result','error','duration'])),terminal:true}
}
export function actionInput(runtime:string,o:any,id:string,tool:string):ActionFields{
  if(runtime==='codex'){
    const p=o.payload
    if(o.type==='response_item'&&['local_shell_call','tool_search_call','image_generation_call'].includes(p.type)){
      const request=values(p,['action','arguments','input','query','prompt','execution'])
      const response=values(p,['status','output','result','error'])
      return {input:Object.keys(request).length?format(request):undefined,output:Object.keys(response).length?format(response):undefined,terminal:!!p.status}
    }
    if(o.type!=='response_item'||!['function_call','custom_tool_call'].includes(p.type)||p.call_id!==id)throw 'incomplete'
    if(p.name==='mcp__iapeer__send_to_peer'||p.namespace==='mcp__iapeer'&&p.name==='send_to_peer')throw 'incomplete'
    const input=p.type==='function_call'?p.arguments:p.input
    return {input:p.namespace||p.name!==tool?format(values(p,['namespace','name','arguments','input'])):format(input),name:p.type}
  }
  if(runtime==='claude'){
    const b=block(o,'tool_use',id)
    return {input:format(b.name===tool?b.input:values(b,['name','input']))}
  }
  const props=o.properties
  if(o.type==='permission.asked'&&tool==='permission')
    return {input:format(values(props,['permission','title','patterns','metadata','always','tool'])),name:'permission'}
  if((o.type==='session.error'||o.type==='message.updated')&&(tool==='session.error'||tool==='interrupt'))
    return {name:'error'}
  const part=props?.part
  if(part?.type!=='tool'&&tool==='compact')throw 'restricted'
  if(part?.type!=='tool')throw 'incomplete'
  return {input:format(part.tool===tool?part.state.input:{tool:part.tool,input:part.state.input}),part:part.id,name:part.tool}
}
export function actionResult(a:ActionFields,runtime:string,o:any,id:string){
  if(runtime==='codex'){
    if(o.type!=='response_item'||o.payload.type!==a.name+'_output'||o.payload.call_id!==id)throw 'incomplete'
    const result=format(o.payload.output)
    a.output=a.output===undefined?result:format({execution:a.output,result})
  }else if(runtime==='claude'){
    a.output=format(block(o,'tool_result',id).content)
  }else{
    if(!a.part&&a.name==='permission'&&o.type==='permission.replied'){
      a.output=format(values(o.properties,['reply','response','message']));a.terminal=true;return
    }
    if(!a.part&&a.name==='error'){
      a.output=format(o.type==='session.error'?o.properties.error:o.properties.info.error);a.terminal=true;return
    }
    const part=o.properties?.part
    if(part?.type!=='tool'||part.id!==a.part||part.tool!==a.name)throw 'incomplete'
    const st=part.state
    a.output=format(values(st,['status','title','time','output','error','metadata','attachments','input']))
  }
  a.terminal=true
}
