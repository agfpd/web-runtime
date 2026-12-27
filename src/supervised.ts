import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {resolveIapeerRoot} from './manifest.ts'
import {sessionHead,codexSessions} from './sessionHead.ts'

const run=promisify(execFile)
export type Owner={pid:number,start:number,token:string}
const envC={LC_ALL:'C',PATH:'/bin:/usr/bin:/usr/sbin'}

// As in supervisor/nativeIdle: bind the active native session, not the most
// recently touched file in a potentially shared working directory.
export async function processes(){
  const {stdout}=await run('/bin/ps',['-axo','pid=,ppid=,lstart='],{env:envC,timeout:1200})
  return stdout.split('\n').flatMap(line=>{
    const m=line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    return m?[{pid:Number(m[1]),parent:Number(m[2]),token:m[3]}]:[]
  })
}
export function small(path:string,start=0){
  const s=lstatSync(path)
  if(!s.isFile()||s.size>256*1024||s.mtimeMs<start||s.mtimeMs>Date.now()+1000)throw Error()
  return readFileSync(path,'utf8')
}
export function owner(path:string,rows:Awaited<ReturnType<typeof processes>>):Owner|null{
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

// A single Codex process can hold several descriptors while running
// helpers. Reject competing roots and unknown evidence, not proven children.
export async function openRoot(pid:number,env:NodeJS.ProcessEnv){
  const base=realpathSync(codexSessions(env))
  const {stdout}=await run('/usr/sbin/lsof',['-nP','-Fn','-a','-p',String(pid)],{env:envC,timeout:1500})
  const files=[...new Set(stdout.split('\n').filter(l=>l.startsWith('n'+base+'/')&&l.endsWith('.jsonl')).map(l=>l.slice(1)))]
    .filter(file=>sessionHead(file)?.root!==false)
  if(files.length===1&&sessionHead(files[0]!)?.root)return files[0]
}

// Only used for ambiguous live candidates on the HTTP thread. Never block
// on ps/lsof; with a supervisor, wait for positive evidence. A reader pins
// its native turn independently and does not poll process state mid-turn.
type Binding={key:string,until:number,path?:string}
const bindings=new Map<string,Binding>()
export function supervisedRoot(peer:string,candidates:string[],env:NodeJS.ProcessEnv,required=false){
  const path=join(resolveIapeerRoot(env),'state','supervisor','codex-'+peer+'.pid')
  let record
  try{record=small(path).trim()}catch(e:any){
    // Older installations without a supervisor record keep legacy discovery.
    return e.code==='ENOENT'&&!required?candidates[0]!:null
  }
  // A different most-recent root may be an in-process /resume.
  const key=JSON.stringify([record,candidates])
  const current=bindings.get(path)
  if(current?.key===key&&current.until>Date.now())return current.path??null
  if(bindings.size>=128)bindings.delete(bindings.keys().next().value!)
  const binding:Binding={key,until:Date.now()+10000}
  bindings.set(path,binding)
  void (async()=>{
    const before=owner(path,await processes())
    if(!before)return
    const file=await openRoot(before.pid,env)
    if(!file)return
    const after=owner(path,await processes())
    if(before.pid!==after?.pid||before.token!==after.token||record!==small(path).trim())return
    binding.path=candidates.find(p=>realpathSync(p)===file)
  })().catch(()=>{}).finally(()=>{if(!binding.path)binding.until=Date.now()+2500})
  return null
}
