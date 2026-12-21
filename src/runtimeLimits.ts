import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {closeSync,lstatSync,openSync,readFileSync,readSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {locatePeer,readTailObjects} from './activity.ts'
import {resolveIapeerRoot} from './manifest.ts'
import {fleetGetJson} from './fleet.ts'
import {windows} from './panel.ts'

const run=promisify(execFile)
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
type Runtime='codex'|'claude'
type Sample=ReturnType<typeof windows>
type Owner={pid:number,start:number,token:string}
const envC={LC_ALL:'C',PATH:'/bin:/usr/bin:/usr/sbin'}

// As in supervisor/nativeIdle: bind the active native session, not the most
// recently touched file in a potentially shared working directory.
async function processes(){
  const {stdout}=await run('/bin/ps',['-axo','pid=,ppid=,lstart='],{env:envC,timeout:1200})
  return stdout.split('\n').flatMap(line=>{
    const m=line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    return m?[{pid:Number(m[1]),parent:Number(m[2]),token:m[3]}]:[]
  })
}
function small(path:string,start=0){
  const s=lstatSync(path)
  if(!s.isFile()||s.size>256*1024||s.mtimeMs<start||s.mtimeMs>Date.now()+1000)throw Error()
  return readFileSync(path,'utf8')
}
function owner(path:string,rows:Awaited<ReturnType<typeof processes>>):Owner|null{
  try{
    const record=small(path).trim()
    const parent=rows.find(r=>r.pid+' '+r.token===record)
    if(!parent)return null
    const children=rows.filter(r=>r.parent===parent.pid)
    if(children.length!==1)return null
    const {pid,token}=children[0]!
    const start=Date.parse(token)
    return Number.isFinite(start)?{pid,start,token:record+' '+token}:null
  }catch{return null}
}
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
  const fd=openSync(file,'r'),buf=Buffer.alloc(256*1024)
  let line
  try{line=buf.toString('utf8',0,readSync(fd,buf,0,buf.length,0)).split('\n',1)[0]}finally{closeSync(fd)}
  const meta=JSON.parse(line!),sid=meta.payload?.id
  if(meta.type!=='session_meta'||typeof sid!=='string'||!uuid.test(sid)||!file.endsWith('-'+sid+'.jsonl')||
     realpathSync(meta.payload.cwd)!==cwd)return []
  const rows=readTailObjects(file,512*1024)
  const sample=rows.reverse().find((r:any)=>r?.type==='event_msg'&&r.payload?.type==='token_count'&&r.payload.rate_limits?.limit_id==='codex') as any
  return sample&&Date.parse(sample.timestamp)>=start?windows([sample]):[]
}
async function sample(rt:Runtime,child:Owner,cwd:string,env:NodeJS.ProcessEnv){
  const home=env.HOME!
  if(rt==='claude')return claudeSample(env.CLAUDE_CONFIG_DIR||join(home,'.claude'),
    env.STATUSLINE_STATE_DIR||join(home,'.claude','statusline-injector'),cwd,child)
  const base=realpathSync(join(env.CODEX_HOME||join(home,'.codex'),'sessions'))
  const {stdout}=await run('/usr/sbin/lsof',['-nP','-Fn','-a','-p',String(child.pid)],{env:envC,timeout:1500})
  const files=[...new Set(stdout.split('\n').filter(l=>l.startsWith('n'+base+'/')&&l.endsWith('.jsonl')))]
  return files.length===1?codexSample(files[0]!.slice(1),cwd,child.start):[]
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
