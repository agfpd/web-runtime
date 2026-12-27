import {constants,lstatSync,realpathSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {open} from 'node:fs/promises'
import {isAbsolute,join} from 'node:path'
import {locatePeer,readTailObjects} from './activity.ts'
import {resolveIapeerRoot} from './manifest.ts'
import {fleetGetJson} from './fleet.ts'
import {windows} from './panel.ts'
import {sessionHead} from './sessionHead.ts'
import {type Owner,owner,processes,small,openRoot} from './supervised.ts'
import {CodexScope} from './codexScope.ts'
import {activeDialog,dialogEnd,dialogFile,sameDialog,type DialogInterval} from './dialogBinding.ts'
import {identifier} from './mcp.ts'

const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
type Runtime='codex'|'claude'
type Sample=ReturnType<typeof windows>
type Model={model?:string,effort?:string,contextUsed?:number,contextWindow?:number}
type Limits=Record<Runtime,Sample>&{models?:Partial<Record<Runtime|'opencode',Model>>}
const efforts=new Set(['none','minimal','low','medium','high','xhigh','ultra','max'])
function modelId(id:unknown):id is string{
  return identifier(id)&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)&&
    !/(?:^|[_.-])(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|bearer|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|eyJ)|\.\.|^[a-f0-9]{24,}$/i.test(id)&&!uuid.test(id)
}
function observed(model:unknown,effort?:unknown):Model|undefined{
  const value:Model={}
  if(modelId(model))value.model=model
  if(typeof effort==='string'&&efforts.has(effort))value.effort=effort
  if(value.model||value.effort)return value
}
// Replace both numbers as a unit. Never mutate a cached cursor or carry
// capacity over from an older sample (even with the same model ID).
function withContext(value:Model|undefined,used?:number,capacity?:number):Model|undefined{
  if(!value?.model)return value
  const {contextUsed,contextWindow,...base}=value
  return typeof used==='number'&&typeof capacity==='number'&&Number.isSafeInteger(used)&&Number.isSafeInteger(capacity)&&
    used>0&&used<=capacity&&capacity<=1_000_000_000?{...base,contextUsed:used,contextWindow:capacity}:base
}
// The plugin records the last assistant of its selected session, not launch
// settings. Recheck the atomic record behind Fleet's private_dir and model.
export function opencodeModel(rt:any,peer:string,cwd:string){
  if(rt?.runtime!=='opencode'||rt.status!=='live'||rt.agent===false||
     typeof rt.private_dir!=='string'||!isAbsolute(rt.private_dir)||typeof rt.model!=='string')return
  const parts=rt.model.split('/')
  if(parts.length!==2||!parts.every(modelId))return
  const state=JSON.parse(small(join(rt.private_dir,'state.json')))
  if(state.schema===1&&state.identity==='opencode-'+peer&&state.model===rt.model&&
     typeof state.sessionID==='string'&&state.sessionID&&typeof state.launchID==='string'&&state.launchID&&
     ['idle','busy','approval'].includes(state.status)&&realpathSync(state.cwd)===cwd)return observed(parts[1])
}

export function claudeInfo(dir:string,states:string,cwd:string,child:Owner):{limits:Sample,model?:Model}{
  const sessionPath=join(dir,'sessions',child.pid+'.json')
  const sessionRecord=small(sessionPath,child.start)
  const session=JSON.parse(sessionRecord)
  const sid=session.sessionId
  if(session.pid!==child.pid||typeof sid!=='string'||!uuid.test(sid)||realpathSync(session.cwd)!==cwd)return {limits:[]}
  const file=join(states,'state-'+sid+'.json')
  const state=JSON.parse(small(file,child.start))
  if(state.session_id!==sid||realpathSync(state.cwd)!==cwd||state.isSidechain||state.agent_id!=null||
     small(sessionPath,child.start)!==sessionRecord)return {limits:[]}
  const at=lstatSync(file).mtimeMs
  const limits=([['five_hour',300],['seven_day',10080]] as const).flatMap(([key,minutes])=>{
    const slot=state.rate_limits?.[key]
    const used=slot?.used_percentage,resetAt=slot?.resets_at
    if(!Number.isFinite(used)||used<0||used>100||!Number.isSafeInteger(resetAt)||
       resetAt*1000<=Math.max(Date.now(),at)||resetAt*1000>at+minutes*60000)return []
    return [{minutes,remaining:Math.floor(100-used),resetAt}]
  })
  const ctx=state.context_window,u=ctx?.current_usage
  const inputs=[u?.input_tokens,u?.cache_read_input_tokens,u?.cache_creation_input_tokens]
  const used=inputs.every(n=>Number.isSafeInteger(n)&&n>=0)?inputs.reduce((sum,n)=>sum+n,0):undefined
  return {limits,model:withContext(observed(state.model?.id,state.effort?.level),used,ctx?.context_window_size)}
}
export function claudeSample(dir:string,states:string,cwd:string,child:Owner):Sample{
  return claudeInfo(dir,states,cwd,child).limits
}
function rootId(file:string,cwd:string,dialog?:DialogInterval){
  const st=lstatSync(file)
  if(!st.isFile()||dialog&&(!dialogFile(dialog,st)||dialog.path!==file))return
  const head=sessionHead(file,dialog?.fileKey),sid=head?.id
  if(!head||!(dialog?head.dialog&&dialog.threadId===sid:head.root)||!sid||!uuid.test(sid)||!file.endsWith('-'+sid+'.jsonl')||
     !head.cwd||realpathSync(head.cwd)!==cwd)return
  return sid
}
export function codexSample(file:string,cwd:string,start:number,dialog?:DialogInterval):Sample{
  const sid=rootId(file,cwd,dialog)
  if(!sid)return []
  const scope=new CodexScope(sid,dialog)
  const rows=readTailObjects(file,512*1024,undefined,dialog).filter(o=>scope.accept(o))
  const sample=rows.reverse().find((r:any)=>r?.type==='event_msg'&&r.payload?.type==='token_count'&&r.payload.rate_limits?.limit_id==='codex') as any
  return sample&&Date.parse(sample.timestamp)>=start?windows([sample]):[]
}
// turn_context is written once, potentially many MiB before the latest usage
// sample. Cache the parser cursor, never prompt text. Only read complete rows.
type Cursor={key:string,size:number,stamp:string,offset:number,edge:string,scope:CodexScope,model?:Model}
const cursors=new Map<string,Cursor>()
const scanLimit=32*1024*1024
export async function codexModel(file:string,cwd:string,start:number,dialog?:DialogInterval){
  const sid=rootId(file,cwd,dialog)
  if(!sid)return
  const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const st=await fd.stat()
    if(!st.isFile()||dialog&&!dialogFile(dialog,st))return
    const floor=dialog?.from??0,size=dialogEnd(dialog,st.size)
    const key=JSON.stringify([sid,cwd,start,st.dev,st.ino,dialog?.generation,dialog?.epoch,floor]),stamp=st.mtimeMs+':'+st.ctimeMs
    const old=cursors.get(file)
    if(old?.key===key&&old.size===size&&old.stamp===stamp)return old.model
    // A truncate and rewrite can look like append even with the same inode.
    const edge=async(offset:number)=>{
      const tail=Buffer.allocUnsafe(Math.min(offset-floor,256))
      if(tail.length&&(await fd.read(tail,0,tail.length,offset-tail.length)).bytesRead!==tail.length)throw Error()
      return createHash('sha256').update(tail).digest('hex')
    }
    const prev=old?.key===key&&old.size<size&&size-old.offset<=scanLimit&&old.edge===await edge(old.offset)?old:undefined
    const from=prev?.offset??Math.max(floor,size-scanLimit)
    const scope=Object.assign(new CodexScope(sid,dialog),prev?.scope)
    let model=prev?.model,offset=from
    const buf=Buffer.allocUnsafe(size-from)
    for(let n=0;n<buf.length;){
      const {bytesRead}=await fd.read(buf,n,buf.length-n,from+n)
      if(!bytesRead)return
      n+=bytesRead
    }
    let i=0
    for(let end;(end=buf.indexOf(10,i))>=0;i=end+1){
      offset=from+end+1
      if((!prev&&from>floor&&i===0)||end-i>2*1024*1024)continue
      const line=buf.subarray(i,end)
      if(!line.includes('turn_context')&&!line.includes('task_started')&&!line.includes('session_meta')&&
         !line.includes('turn_aborted')&&!line.includes('task_complete')&&!line.includes('token_count')&&
         !line.includes('compacted')&&!line.includes('thread_rolled_back'))continue
      let o
      try{o=JSON.parse(line.toString())}catch{continue}
      if(o?.type==='session_meta'){
        if(!scope.accept(o))return
        continue
      }
      const ts=Date.parse(o?.timestamp),p=o?.payload
      if(!(ts>=start&&ts<=Date.now()+1000)||!p||p.parent_thread_id!=null||
         p.agent_path!=null&&p.agent_path!=='/root'||p.isSidechain)continue
      const reset=o.type==='compacted'||o.type==='event_msg'&&
        ['context_compacted','turn_aborted','thread_rolled_back'].includes(p.type)
      // A between-turn compaction may invalidate the last measurement,
      // but must not reopen the sealed turn to late token samples.
      if(reset&&scope.terminal){
        if(Object.assign(new CodexScope(sid),scope,{terminal:false}).accept(o))model=withContext(model)
        continue
      }
      if(!scope.accept(o))continue
      if(scope.started)model=undefined
      if(o.type==='turn_context')model=observed(p.model,p.effort)
      else if(reset)model=withContext(model)
      else if(o.type==='event_msg'&&p.type==='token_count'&&scope.inTask&&scope.turn){
        // Codex includes cached input already. The cumulative session
        // total and the post-compaction zero are not context occupancy.
        model=withContext(model,p.info?.last_token_usage?.input_tokens,p.info?.model_context_window)
      }
    }
    const current=lstatSync(file)
    if(st.dev!==current.dev||st.ino!==current.ino||current.size<size)return
    if(cursors.size>=32)cursors.delete(cursors.keys().next().value!)
    cursors.set(file,{key,size,stamp,offset,edge:await edge(offset),scope,model})
    return model
  }finally{await fd.close()}
}
async function sample(rt:Runtime,child:Owner,cwd:string,env:NodeJS.ProcessEnv,legacy:boolean){
  const home=env.HOME!
  if(rt==='claude')return claudeInfo(env.CLAUDE_CONFIG_DIR||join(home,'.claude'),
    env.STATUSLINE_STATE_DIR||join(home,'.claude','statusline-injector'),cwd,child)
  const file=await openRoot(child.pid,env)
  const limits=file?codexSample(file,cwd,child.start):[]
  const model=file&&!legacy?await codexModel(file,cwd,child.start).catch(()=>undefined):undefined
  return {limits,model}
}

export async function runtimeLimits(peer:string,env:NodeJS.ProcessEnv,legacy=false){
  const result:Limits={codex:[],claude:[]}
  try{
    const loc=locatePeer(peer,env)
    if(!loc)return result
    const fleet=await fleetGetJson('/fleet/v1/snapshot',env)
    if(fleet.status!==200)return result
    const p=JSON.parse(fleet.body).peers.find((v:any)=>v.personality===peer)
    if(!p||p.intelligence!=='artificial')return result
    const active=(['codex','claude'] as const).filter(rt=>(!legacy||rt==='codex')&&loc.runtimes.includes(rt)&&
      p.runtimes.some((r:any)=>r.runtime===rt&&r.agent!==false&&r.status==='live'))
    const cwd=realpathSync(loc.cwd),root=resolveIapeerRoot(env)
    if(p.cwd&&realpathSync(p.cwd)!==cwd)return result
    if(!legacy&&loc.runtimes.includes('opencode')){
      try{
        const model=opencodeModel(p.runtimes.find((r:any)=>r.runtime==='opencode'),peer,cwd)
        if(model)result.models={opencode:model}
      }catch{/* Other sources remain independent. */}
    }
    if(!active.length)return result
    const rows=await processes()
    await Promise.all(active.map(async rt=>{
      try{
        if(rt==='codex'){
          const b=await activeDialog(peer,cwd,env,rows)
          if(b!==undefined){
            if(!b)return
            const limits=codexSample(b.path,cwd,b.startedAt,b)
            const model=legacy?undefined:await codexModel(b.path,cwd,b.startedAt,b).catch(()=>undefined)
            const current=await activeDialog(peer,cwd,env)
            if(current&&sameDialog(b,current)&&dialogEnd(b,Infinity)<=dialogEnd(current,Infinity)){
              result.codex=limits
              if(model)(result.models??={}).codex=model
            }
            return
          }
        }
        const path=join(root,'state','supervisor',rt+'-'+peer+'.pid')
        const child=owner(path,rows)
        if(!child)return
        const {limits,model}=await sample(rt,child,cwd,env,legacy)
        if(!limits.length&&!model)return
        const current=owner(path,await processes())
        if(current?.pid===child.pid&&current.token===child.token&&
           (rt!=='codex'||await activeDialog(peer,cwd,env)===undefined)){
          result[rt]=limits
          if(model)(result.models??={})[rt]=model
        }
      }catch{/* Missing or ambiguous evidence: never fall back to another session. */}
    }))
  }catch{/* The chat remains usable without quota data. */}
  return result
}
