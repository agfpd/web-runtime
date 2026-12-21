import {fields,restricted} from './visibility.ts'
import {sessionMeta} from './sessionHead.ts'
// On-demand replay only. No client-supplied locator, no network, no raw row
// leaves this module. Match immutable row commitments, not "latest session".
import {constants} from 'node:fs'
import {open,readFile,readdir,realpath,type FileHandle} from 'node:fs/promises'
import {join,basename,resolve} from 'node:path'
import {homedir} from 'node:os'
import {bindSource,capBody,claudeProjectDirName,nativeParser,newOpencodeReducer} from './activity.ts'
import {opencodeJournalPath} from './opencode.ts'
import {resolveIapeerRoot} from './manifest.ts'
import type {StoredToolStep} from './history.ts'

type Failure='ambiguous'|'missing'|'restricted'|'incomplete'|'limit'
type Call={step:StoredToolStep; key:string; input?:string; output?:string; done?:boolean; error?:boolean; bad?:boolean}
export type Target={step:StoredToolStep; runtime:string; sequence:StoredToolStep[]; slot:number}
export type Result={source:string;inputUnavailable?:Failure;outputUnavailable?:Failure;input?:string;output?:string;isError?:boolean;outputTruncated?:boolean;inputTruncated?:boolean}|{unavailable:Failure}
const unavailable=(unavailable:Failure)=>({unavailable})
const permitted:Record<string,string[]>={
 codex:['Shell','exec_command','shell','write_stdin','Patch'],
 claude:['Bash','Read','Grep','Glob','Write','Edit'],
 opencode:['bash','read','write','edit','grep','glob']
}
export function supported(runtime:string,tool:string){return Object.hasOwn(permitted,runtime)&&permitted[runtime]!.includes(tool)}
// A negative index only. No command/output, match decision or path from
// the client. If the anchor is present we still replay and verify everything.
const journals=new Map<string,{stamp:string,anchors:Set<string>}>()
function anchor(s:StoredToolStep){
  return createHash('sha256').update(JSON.stringify([s.at,s.tool,s.label,s.input,s.output,s.outcome,!!s.isError])).digest('hex')
}
let active=0

// Never open a changed file. Render only the committed FileChange, after
// checking the entire batch (including paths) before formatting or capping.
function patchText(changes:Record<string,any>){
  const blocks:string[]=[]
  for(const [path,change] of Object.entries(changes)){
    if(!path || /[\r\n\0]/.test(path) || restricted(path))return
    const {type,content,unified_diff,move_path}=change??{}
    if(type==='update'){
      if(typeof unified_diff!=='string'||restricted(unified_diff))return
      if(move_path!=null&&(typeof move_path!=='string'||!move_path||/[\r\n\0]/.test(move_path)||restricted(move_path)))return
      blocks.push('*** Update File: '+path+(move_path?'\n*** Move to: '+move_path:'')+'\n'+unified_diff)
    }else if(type==='add'||type==='delete'){
      if(typeof content!=='string'||restricted(content))return
      const add=type==='add'
      blocks.push((add?'*** Add File: ':'*** Delete File: ')+path+'\n'+
        (content?content.replace(/\n$/,'').replace(/^/gm,add?'+':'-')+'\n':''))
    }else return
  }
  return blocks.join('')
}
export async function primary(env:NodeJS.ProcessEnv,peer:string,t:Target,blocked:RegExp|null,signal:AbortSignal):Promise<Result>{
  if(active>=2)return unavailable('limit')
  active++
  try{return await replay(env,peer,t,blocked,signal)}catch(e){
    return unavailable(e==='limit'?'limit':e==='incomplete'?'incomplete':'missing')
  }finally{active--}
}

// Bounded snapshot: never read past the original file length, even while the
// agent appends. Keep at most one partial line across chunks; yield between reads.
async function* batches(fd:FileHandle,size:number,guard:()=>void){
 const buf=Buffer.allocUnsafe(128*1024),decoder=new TextDecoder('utf-8',{fatal:true})
 let partial=''
 for(let offset=0;offset<size;){
   guard()
   const {bytesRead}=await fd.read(buf,0,Math.min(size-offset,buf.length),offset)
   if(!bytesRead)throw 'incomplete'
   offset+=bytesRead
   const text=partial+decoder.decode(buf.subarray(0,bytesRead),{stream:offset<size})
   const lines=text.split('\n')
   partial=lines.pop()!
   if(partial.length>4*1024*1024)throw 'limit'
   yield lines
 }
 if(partial)throw 'incomplete'
}

async function replay(env:NodeJS.ProcessEnv,peer:string,t:Target,blocked:RegExp|null,signal:AbortSignal):Promise<Result>{
  const {step,runtime}=t
  if(!supported(runtime,step.tool))return unavailable('restricted')
  const profileFile=join(resolveIapeerRoot(env),'peers-profiles.json')
  const profiles=await readFile(profileFile,'utf8')
  const rows=JSON.parse(profiles).peers
  const found=rows.filter((r:any)=>r.personality===peer)
  if(found.length!==1||!found[0].cwd)return unavailable('missing')
  const cwd=resolve(found[0].cwd),home=env.HOME||homedir()
  const oc=runtime==='opencode', codex=runtime==='codex'
  const matches=(r:any)=>r.cwd&&(codex?resolve(r.cwd)===cwd:claudeProjectDirName(resolve(r.cwd))===claudeProjectDirName(cwd))
  if(!oc&&rows.filter(matches).length!==1)return unavailable('ambiguous')
  const files:string[]=[]
  const journal=oc?opencodeJournalPath(peer):null
  let budget=160*1024*1024,entries=0
  const until=performance.now()+2400
  function guard(){if(signal.aborted||performance.now()>until||entries>8192||budget<0)throw 'limit'}
  async function walk(dir:string,depth:number){
    guard()
    for(const e of await readdir(dir,{withFileTypes:true})){
      entries++;guard()
      if(e.isDirectory()&&depth>0&&/^\d+$/.test(e.name))await walk(join(dir,e.name),depth-1)
      if(e.isFile()&&e.name.endsWith('.jsonl')&&(!codex||e.name.startsWith('rollout-')))files.push(join(dir,e.name))
    }
  }
  if(oc){
    if(!journal)return unavailable('missing')
    for(let i=4;i>=0;i--)files.push(journal+(i?'.'+i:''))
  }else if(codex)await walk(join(home,'.codex','sessions'),3)
  else await walk(join(home,'.claude','projects',claudeProjectDirName(cwd)),0)
  const reducer=newOpencodeReducer()
  const calls:Call[]=[], byId=new Map<string,Call>()
  const probe=!step.sourceHash&&codex?t.sequence.find(s=>s.input&&s.output&&!s.inputTruncated&&!s.outputTruncated&&!s.outbound):undefined
  const wanted=probe?anchor(probe):undefined
  const sessions=new Set<string>()
  let parsed=0
  for(const path of files){
    guard()
    if(step.sourceHash&&!oc&&!step.sourceHash.startsWith(sourcePrefix(path)))continue
    const actual=await realpath(path).catch(()=>null)
    if(!actual){if(oc&&path!==journal)continue;throw 'incomplete'}
    if(actual!==path)throw 'incomplete'
    const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const st=await fd.stat()
      if(!st.isFile()||st.nlink!==1)throw 'incomplete'
      let sid=basename(path,'.jsonl')
      if(codex){
        const meta=await sessionMeta(fd,st.size)
        if(meta.type!=='session_meta'||meta.payload?.cwd!==cwd)continue
        sid=meta.payload.id
        if(typeof sid!=='string'||!sid||!path.endsWith(sid+'.jsonl'))throw 'incomplete'
        if(sessions.has(sid))return unavailable('ambiguous')
        sessions.add(sid)
      }
      const stamp=[st.dev,st.ino,st.size,st.ctimeMs,st.mtimeMs].join(':')
      const index=journals.get(path)
      if(wanted&&index?.stamp===stamp&&!index.anchors.has(wanted))continue
      const first=calls.length
      budget-=st.size;guard()
      const parse=nativeParser(runtime,undefined,undefined,sid)
      for await(const lines of batches(fd,st.size,guard))for(const line of lines){
        if(!line)continue
        if(++parsed%200===0){await new Promise<void>(r=>setImmediate(r));guard()}
        if(line.length>4*1024*1024)throw 'limit'
        const o=JSON.parse(line),p=o.payload
        if(oc){
          if(o.identity!=='opencode-'+peer)throw 'incomplete'
          sid=JSON.stringify([o.launchID,o.sessionID])
        }else if(codex){
          if(p?.thread_id&&p.thread_id!==sid)continue
        }else if(o.sessionId!==sid||o.cwd&&o.cwd!==cwd)continue
        const raw=parse?parse(o):reducer.reduce(o) as ReturnType<NonNullable<ReturnType<typeof nativeParser>>>
        const events=step.sourceHash?bindSource(path,runtime,o,raw):raw
        for(const e of events){
          if(e.kind!=='tool'&&e.kind!=='tool-result')continue
          const native=codex&&p?.item?.type==='CommandExecution'?p.item:null
          const patch=codex&&p?.item?.type==='FileChange'&&e.kind==='tool'&&e.tool==='Patch'?p.item:null
          const id=patch?.id||native?.id||e.callId
          // Direct exec_command and its FileChange may share the provider ID.
          const key=JSON.stringify(patch?[sid,id,'FileChange']:[sid,id])
          if(e.kind==='tool-result'){
            const call=byId.get(key)
            if(!call)continue
            if(call.done||e.outputTruncated)call.bad=true
            call.done=true;call.output=e.output;call.error=e.isError
            call.step.output=e.output;call.step.isError=e.isError
            continue
          }
          const call:Call={step:{...e},key,input:e.input,bad:!id||!!e.inputTruncated}
          if(calls.length>=8192)throw 'limit'
          calls.push(call)
          if(!id)continue
          const dup=byId.get(key)
          if(dup){dup.bad=true;call.bad=true}
          byId.set(key,call)
          if(patch){
            if(step.tool==='Patch' && step.sourceHash && step.sourceHash===e.sourceHash){
              call.input=patchText(patch.changes)
              if(!call.input)return unavailable('restricted')
              call.error=e.isError;call.done=true
              if(step.outcome!==e.outcome||!!step.isError!==!!e.isError)call.bad=true
            }
          }else if(native){
            if(!native.command.every((v:unknown)=>typeof v==='string'))call.bad=true
            call.input=JSON.stringify(native.command,null,1)
            call.output=typeof native.aggregated_output==='string'?native.aggregated_output:undefined
            if(Number.isInteger(native.exit_code))call.output=(call.output===undefined?'Output not recorded':call.output)+'\nExit '+native.exit_code
            call.error=e.isError;call.done=true
          }else if(codex && (p?.namespace||p?.name!==e.tool))call.bad=true
          else if(oc && o.properties?.part?.tool!==e.tool)call.bad=true
          else if(runtime==='claude'&&!o.message?.content?.some((v:any)=>v.type==='tool_use'&&v.id===id&&v.name===e.tool))call.bad=true
        }
      }
      const end=await fd.stat()
      if(end.nlink!==1||end.size<st.size || end.size===st.size&&end.mtimeMs!==st.mtimeMs)throw 'incomplete'
      if(wanted&&end.size===st.size&&end.ctimeMs===st.ctimeMs){
        if(journals.size>=64)journals.delete(journals.keys().next().value!)
        journals.set(path,{stamp,anchors:new Set(calls.slice(first).map(c=>anchor(c.step)))})
      }
    }finally{await fd.close()}
  }
  guard()
  if(profiles!==await readFile(profileFile,'utf8')||oc&&journal!==opencodeJournalPath(peer))return unavailable('restricted')
  const selected=step.sourceHash?calls.filter(c=>c.step.sourceHash===step.sourceHash):legacy(calls,t)
  if(selected.length!==1)return unavailable(selected.length?'ambiguous':'missing')
  const c=selected[0]!
  if(c.bad||c.step.tool!==step.tool||!c.done||!c.input)return unavailable('incomplete')
  // A separate result row can change without changing the invocation hash.
  // Compare to the committed public-tool projection, never borrow another result.
  if(step.output!==undefined&&(step.output!==c.step.output||!!step.isError!==!!c.step.isError))return unavailable('incomplete')
  if(step.input!==undefined&&step.input!==c.step.input)return unavailable('incomplete')
  if(blocked&&[c.input,c.output].some(x=>x&&blocked.test(x)))return unavailable('restricted')
  const safe=fields(c.input,c.output)
  const input=safe.input===undefined?undefined:capBody(safe.input),output=safe.output===undefined?undefined:capBody(safe.output)
  return {source:runtime,...safe,input:input?.text,inputTruncated:input?.truncated,output:output?.text,outputTruncated:output?.truncated,isError:c.error}
}
import {createHash} from 'node:crypto'
function sourcePrefix(path:string){return createHash('sha256').update(basename(path)).digest('hex').slice(0,32)}
function legacy(calls:Call[],t:Target){
  const seq=t.sequence
  if(!seq.length||t.slot<0||t.slot>=seq.length||!seq.some(e=>e.input&&e.output&&!e.inputTruncated&&!e.outputTruncated&&!e.outbound))return []
  if(seq.length>2048||seq.length*calls.length>4_000_000)throw 'limit'
  const hits:Call[]=[]
  for(let i=0;i+seq.length<=calls.length;i++){
    if(!seq.every((s,n)=>{
      const c=calls[i+n]!,x=c.step
      return s.at!==undefined&&s.at===x.at&&JSON.parse(c.key)[0]===JSON.parse(calls[i]!.key)[0]&&s.tool===x.tool&&s.input===x.input&&s.output===x.output&&
        s.label===x.label&&s.outcome===x.outcome&&!!s.isError===!!x.isError
    }))continue
    hits.push(calls[i+t.slot]!)
  }
  return hits
}
