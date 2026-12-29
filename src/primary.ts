import {actionInput,actionResult,nativeFields,type ActionFields} from './actionFields.ts'
import {fields,restricted} from './visibility.ts'
import {codexRoot,codexSessions,dialogMeta,sessionMeta} from './sessionHead.ts'
import {CodexScope} from './codexScope.ts'
import {activeDialog,dialogEnd,dialogFile,readDialog,sameDialog,type DialogInterval} from './dialogBinding.ts'
// On-demand replay only. No client-supplied locator, no network, no raw row
// leaves this module. Match immutable row commitments, not "latest session".
import {constants} from 'node:fs'
import {open,readFile,readdir,realpath,type FileHandle} from 'node:fs/promises'
import {join,basename,resolve} from 'node:path'
import {homedir} from 'node:os'
import {bindSource,capBody,claudeProjectDirName,nativeParser,newOpencodeReducer} from './activity.ts'
import {opencodeJournalPath} from './opencode.ts'
import {resolveIapeerRoot} from './manifest.ts'
import {Timeline,type NameIndex} from './actionIndex.ts'
import {callType,externalItem} from './external.ts'
import type {StoredTurn,StoredToolStep} from './history.ts'

type Failure='ambiguous'|'missing'|'restricted'|'incomplete'|'limit'
type Call={turn?:string;action?:ActionFields; step:StoredToolStep; key:string; input?:string; output?:string; done?:boolean; error?:boolean; bad?:boolean}
export type Target={step:StoredToolStep; runtime:string; sequence:StoredToolStep[]; slot:number; owner?:boolean; titleOnly?:boolean}
export type Result={source:string;recipient?:string;completed?:boolean;inputUnavailable?:Failure;outputUnavailable?:Failure;input?:string;output?:string;isError?:boolean;outputTruncated?:boolean;inputTruncated?:boolean}|{unavailable:Failure}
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
    return unavailable(e==='limit'||e==='restricted'||e==='incomplete'?e:'missing')
  }finally{active--}
}

// Bounded snapshot: never read past the original file length, even while the
// agent appends. Keep at most one partial line across chunks; yield between reads.
export async function* batches(fd:FileHandle,size:number,guard:()=>void,from=0){
 const buf=Buffer.allocUnsafe(128*1024),decoder=new TextDecoder('utf-8',{fatal:true})
 let partial=''
 for(let offset=from;offset<size;){
   guard()
   const {bytesRead}=await fd.read(buf,0,Math.min(size-offset,buf.length),offset)
   if(!bytesRead)throw 'incomplete'
   offset+=bytesRead
   const text=partial+decoder.decode(buf.subarray(0,bytesRead),{stream:offset<size})
   const lines=text.split('\n')
   partial=lines.pop()!
   if(partial.length>16*1024*1024)throw 'limit'
   yield lines
 }
 if(partial)throw 'incomplete'
}

// Legacy .52 has commitments but no names. Share replay's profile, file,
// session and parser checks. One pass per journal for the whole page; never
// produce action fields, retain tool bodies, or mutate the signed ledger.
type HeadingScan={runtime:string;prefixes:Set<string>}
const headings=new Map<string,{stamp:string;names:NameIndex}>()
let scanning=0
export async function historicalNames(env:NodeJS.ProcessEnv,peer:string,turns:StoredTurn[],signal:AbortSignal){
  const names:NameIndex=new Map()
  if(scanning>=2)return names
  scanning++
  try{
    for(const runtime of ['codex','claude','opencode']){
      const prefixes=new Set<string>()
      for(const t of turns)if(!t.actionsIndexed&&t.runtime===runtime&&t.peer===peer)for(const s of t.steps){
        if(s.kind==='text'||s.kind==='inbound'||!s.sourceHash)continue
        prefixes.add(s.sourceHash.slice(0,32))
      }
      if(!prefixes.size)continue
      try{
        const result=await replay(env,peer,{runtime,prefixes},null,signal)
        if(result instanceof Map)for(const [hash,value] of result)names.set(hash,value)
      }catch{/* Optional headings must not break history. */}
    }
  }finally{scanning--}
  return names
}

function replay(env:NodeJS.ProcessEnv,peer:string,target:Target,blocked:RegExp|null,signal:AbortSignal):Promise<Result>
function replay(env:NodeJS.ProcessEnv,peer:string,target:HeadingScan,blocked:null,signal:AbortSignal):Promise<NameIndex|ReturnType<typeof unavailable>>
async function replay(env:NodeJS.ProcessEnv,peer:string,t:Target|HeadingScan,blocked:RegExp|null,signal:AbortSignal):Promise<Result|NameIndex>{
  const scan='prefixes' in t?t:undefined
  const names:NameIndex=new Map()
  const {runtime}=t
  const step='step' in t?t.step:undefined
  const owner='owner' in t&&t.owner===true
  if(owner&&step&&!step.sourceHash&&!step.outbound)return unavailable('missing')
  if(step&&(owner?!Object.hasOwn(permitted,runtime):!supported(runtime,step.tool)))return unavailable('restricted')
  const profileFile=join(resolveIapeerRoot(env),'peers-profiles.json')
  const profiles=await readFile(profileFile,'utf8')
  const rows=JSON.parse(profiles).peers
  const found=rows.filter((r:any)=>r.personality===peer)
  if(found.length!==1||!found[0].cwd)return unavailable('missing')
  const cwd=resolve(found[0].cwd),home=env.HOME||homedir()
  const oc=runtime==='opencode', codex=runtime==='codex'
  const dialog=codex?readDialog(peer,cwd,env):undefined
  if(dialog===null)return unavailable('missing')
  const matches=(r:any)=>r.cwd&&(codex?resolve(r.cwd)===cwd:claudeProjectDirName(resolve(r.cwd))===claudeProjectDirName(cwd))
  const unique=oc||rows.filter(matches).length===1
  if(!dialog&&!unique)return unavailable('ambiguous')
  // A signed pre-upgrade (or embedded rollback) CLI commitment is still
  // valid. Never use this exception to walk unbound vscode transcripts.
  const prior=!!(dialog?.first&&step?.at&&step.at<dialog.first)
  const embedded=dialog&&unique&&!!(step?.sourceHash||scan)&&!!(prior||dialog.legacyHost||scan)
  const files:string[]=[]
  const journal=oc?opencodeJournalPath(peer):null
  let budget=160*1024*1024,entries=0
  const until=performance.now()+(scan?950:2400)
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
  }else if(dialog&&!embedded)files.push(...new Set(dialog.intervals.map(b=>b.path)))
  else if(codex)await walk(codexSessions(env),3)
  else await walk(join(home,'.claude','projects',claudeProjectDirName(cwd)),0)
  const reducer=newOpencodeReducer()
  const calls:Call[]=[], byId=new Map<string,Call>()
  const previous=owner&&'sequence' in t&&!t.step.sourceHash&&t.step.outbound?t.sequence[t.slot-1]?.sourceHash:undefined
  if(owner&&step&&!step.sourceHash&&!previous)return unavailable('missing')
  const prefix=step?.sourceHash||previous
  const probe='sequence' in t&&!prefix&&codex?t.sequence.find(s=>s.input&&s.output&&!s.inputTruncated&&!s.outputTruncated&&!s.outbound):undefined
  const wanted=probe?anchor(probe):undefined
  const sessions=new Map<string,string>()
  let parsed=0
  if(scan&&!oc)files.sort().reverse()
  const windows=files.flatMap<{path:string;range?:DialogInterval;limit?:number}>(path=>{
    const ranges=dialog?.intervals.filter(b=>b.path===path)??[]
    if(!ranges.length&&dialog?.managed.has(path))return [] // a lost pin is never a legacy grant
    if(prior&&embedded&&ranges[0]?.from)return [{path,limit:ranges[0].from}]
    return ranges.length?ranges.map(range=>({path,range})):[{path}]
  })
  for(const {path,range,limit} of windows){
    guard()
    if(scan&&!oc&&!scan.prefixes.has(sourcePrefix(path)))continue
    if(prefix&&!oc&&!prefix.startsWith(sourcePrefix(path)))continue
    const actual=await realpath(path).catch(()=>null)
    if(!actual){if(scan||oc&&path!==journal)continue;throw 'incomplete'}
    if(actual!==path&&!range){if(scan)continue;throw 'incomplete'}
    const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const st=await fd.stat()
      if(!st.isFile()||st.nlink!==1)throw 'incomplete'
      let sid=basename(path,'.jsonl')
      if(codex){
        const meta=await sessionMeta(fd,st.size)
        if(range){
          if(!dialogFile(range,st)||meta.type!=='session_meta'||!dialogMeta(meta.payload)||
             meta.payload.id!==range.threadId||await realpath(meta.payload.cwd)!==await realpath(cwd))throw 'incomplete'
          if(range.to===undefined&&!sameDialog(range,await activeDialog(peer,cwd,env)))continue
        }else if(meta.type!=='session_meta'||meta.payload?.cwd!==cwd||!codexRoot(meta.payload))continue
        sid=meta.payload.id??meta.payload.session_id
        if(typeof sid!=='string'||!sid||!path.endsWith(sid+'.jsonl'))throw 'incomplete'
        if(sessions.has(sid)&&sessions.get(sid)!==path)return unavailable('ambiguous')
        sessions.set(sid,path)
      }
      const stamp=[st.dev,st.ino,st.size,st.ctimeMs,st.mtimeMs,limit].join(':')
      const titles:NameIndex=new Map()
      const timeline=new Timeline(titles)
      const cached=scan&&!oc&&!range?headings.get(path):undefined
      if(cached?.stamp===stamp&&scan){
        for(const [hash,v] of cached.names)names.set(hash,v)
        continue
      }
      const index=range?undefined:journals.get(path)
      if(wanted&&index?.stamp===stamp&&!index.anchors.has(wanted))continue
      const first=calls.length
      const until=dialogEnd(range,limit??st.size),from=range?.from??0
      budget-=until-from;guard()
      // Do not pair calls and results across an unobserved interval.
      if(range)byId.clear()
      let turn:string|undefined
      const scope=codex?new CodexScope(sid,range):undefined
      const parse=nativeParser(runtime,undefined,undefined,sid,scope)
      for await(const lines of batches(fd,until,guard,from))for(const line of lines){
        if(!line)continue
        if(++parsed%200===0){await new Promise<void>(r=>setImmediate(r));guard()}
        if(line.length>16*1024*1024)throw 'limit'
        const o=JSON.parse(line),p=o.payload
        if(oc){
          if(o.identity!=='opencode-'+peer)throw 'incomplete'
          sid=JSON.stringify([o.launchID,o.sessionID])
        }else if(!codex&&(o.sessionId!==sid||o.cwd&&o.cwd!==cwd))continue
        // Only reparse a matched row, preserving numeric tokens outside
        // IEEE-754 precision in nested arguments and structured results.
        const exact=()=>JSON.parse(line,(_key,value,ctx?:{source:string})=>
          typeof value==='number'&&ctx&&JSON.stringify(value)!==ctx.source
            ? (JSON as any).rawJSON(ctx.source):value)
        const raw=parse?parse(o):reducer.visible(o) as ReturnType<NonNullable<ReturnType<typeof nativeParser>>>
        if(scope){
          if(!scope.accepted)continue
          turn=scope.turn
        }
        if(owner&&codex&&o.type==='event_msg'&&p?.type==='item_completed'&&
          (['CommandExecution','McpToolCall'].includes(p.item?.type)||externalItem(p.item))&&p.thread_id===sid&&turn&&p.turn_id===turn){
          const direct=byId.get(JSON.stringify([sid,p.item.id]))
          if(direct?.action&&direct.turn===turn&&!direct.action.terminal){
            if(direct.action.output!==undefined)direct.bad=true
            const native=nativeFields(exact().payload.item)
            // A direct call and its terminal item share an invocation ID.
            // Do not lose the completion-only fields (e.g. durationMs).
            direct.action.output=externalItem(p.item)
              ? JSON.stringify({input:native.input,output:native.output},null,2):native.output
            direct.action.caption??=native.caption
          }
        }
        if(!step){
          if(runtime==='claude'&&o.type==='user'&&!o.isMeta&&!o.isCompactSummary&&
            (typeof o.message?.content==='string'||Array.isArray(o.message?.content)&&!o.message.content.some((c:any)=>c?.tool_use_id)))turn=o.uuid
          const scope=oc?o.properties?.part?.messageID:turn??(runtime==='claude'?o.uuid:undefined)
          const group=typeof scope==='string'&&scope?JSON.stringify([sid,scope]):undefined
          for(const e of bindSource(path,runtime,o,raw)){
            if(e.kind==='tool'&&e.sourceHash)timeline.record(group,e)
            if(e.kind==='tool-result'&&e.callId)timeline.result(e.callId,e.resultHash,e.isError)
          }
          continue
        }
        const events=prefix?bindSource(path,runtime,o,raw):raw
        for(const e of events){
          if(e.kind!=='tool'&&e.kind!=='tool-result')continue
          const completion=codex&&o.type==='event_msg'&&p?.type==='item_completed'&&e.kind==='tool'?p.item:null
          const native=completion?.type==='CommandExecution'?completion:null
          const patch=completion?.type==='FileChange'?completion:null
          const mcp=completion?.type==='McpToolCall'?completion:null
          const other=externalItem(completion)?completion:null
          const standalone=codex&&o.type==='response_item'&&callType(p?.type)
          const id=other?.id||patch?.id||native?.id||mcp?.id||e.callId||(standalone&&e.kind==='tool'?e.sourceHash:undefined)
          // Direct exec_command and its FileChange may share the provider ID.
          const inlineError=oc&&(o.type==='session.error'||o.type==='message.updated')
          const key=JSON.stringify(inlineError?[sid,id,o.seq]:
            mcp&&e.kind==='tool'&&e.outbound?[sid,id,'receipt']:patch?[sid,id,'FileChange']:[sid,id])
          if(e.kind==='tool-result'){
            const call=byId.get(key)
            if(!call)continue
            if(call.done||!owner&&e.outputTruncated)call.bad=true
            if(call.action){
              actionResult(call.action,runtime,exact(),id)
            }
            call.done=true;call.output=e.output;call.error=e.isError
            call.step.resultHash=e.resultHash;call.step.output=e.output??'';call.step.isError=e.isError
            continue
          }
          const call:Call={turn,step:{...e},key,input:e.input,bad:!id||!owner&&!!e.inputTruncated}
          if(calls.length>=8192)throw 'limit'
          calls.push(call)
          if(!id)continue
          const dup=byId.get(key)
          if(dup){dup.bad=true;call.bad=true}
          byId.set(key,call)
          if(owner){
            // .50 did not commit outbound receipts. Require the exact prior
            // commitment AND the entire visible receipt, never time alone.
            const prior=calls.at(-2)
            const match=step.sourceHash?step.sourceHash===e.sourceHash:
              previous&&(!range||calls.length-first>1)&&prior?.step.sourceHash===previous&&JSON.parse(prior.key)[0]===sid&&
              e.outbound&&e.at===step.at&&e.input===step.input&&e.label===step.label&&e.outcome===step.outcome
            if(match){
              const item=native||patch||mcp||other
              call.action=item?nativeFields(exact().payload.item):actionInput(runtime,exact(),id,e.tool)
              if(item){call.error=e.isError;call.done=true}
              if(!!e.outbound!==!!step.outbound||step.outcome!==e.outcome)call.bad=true
            }
            continue
          }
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
      if(scan){
        for(const [hash,v] of titles)names.set(hash,v)
        if(!oc&&!range&&end.size===st.size&&end.ctimeMs===st.ctimeMs&&titles.size<=4096){
          if(headings.size>=32)headings.delete(headings.keys().next().value!)
          headings.set(path,{stamp,names:titles})
        }
      }
      if(wanted&&!range&&end.size===st.size&&end.ctimeMs===st.ctimeMs){
        if(journals.size>=64)journals.delete(journals.keys().next().value!)
        journals.set(path,{stamp,anchors:new Set(calls.slice(first).map(c=>anchor(c.step)))})
      }
    }catch(error){
      // A damaged unrelated legacy journal must not discard verified titles
      // from other files. Strict detail replay still fails closed.
      if(!scan||oc||error==='limit')throw error
    }finally{await fd.close()}
  }
  guard()
  if(profiles!==await readFile(profileFile,'utf8')||oc&&journal!==opencodeJournalPath(peer))return unavailable('restricted')
  if(!step||!('sequence' in t))return names
  const selected=owner?calls.filter(c=>c.action):step.sourceHash?calls.filter(c=>c.step.sourceHash===step.sourceHash):legacy(calls,t)
  if(selected.length!==1)return unavailable(selected.length?'ambiguous':'missing')
  const c=selected[0]!
  if(c.bad||c.step.tool!==step.tool||!owner&&(!c.done||!c.input))return unavailable('incomplete')
  // A separate result row can change without changing the invocation hash.
  // Compare to the committed public-tool projection, never borrow another result.
  if(owner&&step.resultHash&&c.step.resultHash!==step.resultHash)return unavailable('incomplete')
  if(step.output!==undefined&&(step.output!==c.step.output||!!step.isError!==!!c.step.isError))return unavailable('incomplete')
  if(step.input!==undefined&&step.input!==c.step.input)return unavailable('incomplete')
  if(owner&&c.action){
    if('titleOnly' in t&&t.titleOnly){
      if(!c.action.caption||!['Web','MCP','Computer Use'].includes(step.tool))return unavailable('missing')
      return {source:runtime,input:c.action.caption}
    }
    const {input,output,recipient,terminal}=c.action
    if(step.outbound&&(!recipient||!step.label?.startsWith(recipient+' · ')))return unavailable('ambiguous')
    if(!step.outbound&&recipient)return unavailable('restricted')
    if([input,output].some(x=>x&&blocked?.test(x)))return unavailable('restricted')
    const data={source:runtime,input,output,recipient,completed:!!terminal,isError:c.error}
    if(Buffer.byteLength(JSON.stringify(data))>16*1024*1024-1024)return unavailable('limit')
    return {...data,...(input===undefined?{inputUnavailable:'incomplete' as const}:{}),
      ...(output===undefined?{outputUnavailable:'incomplete' as const}:{})}
  }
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
