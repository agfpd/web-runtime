import {lstatSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {locatePeer,readTailObjects} from './activity.ts'
import {resolveIapeerRoot} from './manifest.ts'
import {fleetGetJson} from './fleet.ts'
import {windows} from './panel.ts'
import {sessionHead} from './sessionHead.ts'
import {type Owner,owner,processes,small,openRoot} from './supervised.ts'
import {CodexScope} from './codexScope.ts'

const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
type Runtime='codex'|'claude'
type Sample=ReturnType<typeof windows>
export function claudeSample(dir:string,states:string,cwd:string,child:Owner):Sample{
  const session=JSON.parse(small(join(dir,'sessions',child.pid+'.json'),child.start))
  const sid=session.sessionId
  if(session.pid!==child.pid||typeof sid!=='string'||!uuid.test(sid)||realpathSync(session.cwd)!==cwd)return []
  const file=join(states,'state-'+sid+'.json')
  const state=JSON.parse(small(file,child.start))
  if(state.session_id!==sid||realpathSync(state.cwd)!==cwd)return []
  const at=lstatSync(file).mtimeMs
  return ([['five_hour',300],['seven_day',10080]] as const).flatMap(([key,minutes])=>{
    const slot=state.rate_limits?.[key]
    const used=slot?.used_percentage,resetAt=slot?.resets_at
    if(!Number.isFinite(used)||used<0||used>100||!Number.isSafeInteger(resetAt)||
       resetAt*1000<=Math.max(Date.now(),at)||resetAt*1000>at+minutes*60000)return []
    return [{minutes,remaining:Math.floor(100-used),resetAt}]
  })
}
export function codexSample(file:string,cwd:string,start:number):Sample{
  if(!lstatSync(file).isFile())return []
  const head=sessionHead(file),sid=head?.id
  if(!head?.root||!sid||!uuid.test(sid)||!file.endsWith('-'+sid+'.jsonl')||
     !head.cwd||realpathSync(head.cwd)!==cwd)return []
  const scope=new CodexScope(sid)
  const rows=readTailObjects(file,512*1024).filter(o=>scope.accept(o))
  const sample=rows.reverse().find((r:any)=>r?.type==='event_msg'&&r.payload?.type==='token_count'&&r.payload.rate_limits?.limit_id==='codex') as any
  return sample&&Date.parse(sample.timestamp)>=start?windows([sample]):[]
}
async function sample(rt:Runtime,child:Owner,cwd:string,env:NodeJS.ProcessEnv){
  const home=env.HOME!
  if(rt==='claude')return claudeSample(env.CLAUDE_CONFIG_DIR||join(home,'.claude'),
    env.STATUSLINE_STATE_DIR||join(home,'.claude','statusline-injector'),cwd,child)
  const file=await openRoot(child.pid,env)
  return file?codexSample(file,cwd,child.start):[]
}

export async function runtimeLimits(peer:string,env:NodeJS.ProcessEnv,legacy=false){
  const result:Record<Runtime,Sample>={codex:[],claude:[]}
  try{
    const loc=locatePeer(peer,env)
    if(!loc)return result
    const fleet=await fleetGetJson('/fleet/v1/snapshot',env)
    if(fleet.status!==200)return result
    const p=JSON.parse(fleet.body).peers.find((v:any)=>v.personality===peer)
    if(!p||p.intelligence!=='artificial')return result
    const active=(['codex','claude'] as const).filter(rt=>(!legacy||rt==='codex')&&loc.runtimes.includes(rt)&&
      p.runtimes.some((r:any)=>r.runtime===rt&&r.agent!==false&&r.status==='live'))
    if(!active.length)return result
    const cwd=realpathSync(loc.cwd),root=resolveIapeerRoot(env)
    if(p.cwd&&realpathSync(p.cwd)!==cwd)return result
    const rows=await processes()
    await Promise.all(active.map(async rt=>{
      try{
        const path=join(root,'state','supervisor',rt+'-'+peer+'.pid')
        const child=owner(path,rows)
        if(!child)return
        const value=await sample(rt,child,cwd,env)
        if(!value.length)return
        const current=owner(path,await processes())
        if(current?.pid===child.pid&&current.token===child.token)result[rt]=value
      }catch{/* Missing or ambiguous evidence: never fall back to another session. */}
    }))
  }catch{/* The chat remains usable without quota data. */}
  return result
}
