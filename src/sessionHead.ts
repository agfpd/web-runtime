// Discovery runs on the HTTP thread. Read only session_meta, not a potentially
// multi-GB transcript. Cache identity, not prompts or whole metadata objects.
import {closeSync,constants,fstatSync,openSync,readSync,statSync} from 'node:fs'
import type {FileHandle} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join,basename} from 'node:path'

const MAX=1024*1024
export const codexSessions=(env:NodeJS.ProcessEnv)=>join(env.CODEX_HOME||join(env.HOME||homedir(),'.codex'),'sessions')

// A spawned thread shares both its cwd AND its session_id with the TUI.
// "id" is the native thread; only a root belongs to this console. Older
// CLI journals lack source/lineage tags. Never reinterpret an explicit
// non-TUI source (including a new object-shaped source) as a legacy one.
export function codexRoot(p:any){
  return !!p&&typeof p==='object'&&
    (p.source==null||p.source==='cli')&&(p.thread_source==null||p.thread_source==='user')&&
    p.parent_thread_id==null&&(p.agent_path==null||p.agent_path==='/root')&&
    (p.id==null||p.session_id==null||p.id===p.session_id)
}
// A remote codex-tui can label itself vscode. This shape alone is NEVER
// discovery evidence. Only a matching supervisor interval can authorize it.
export function dialogMeta(p:any){
  return !!p&&typeof p.id==='string'&&(p.session_id==null||p.session_id===p.id)&&
    !p.isSidechain&&p.parent_thread_id==null&&p.forked_from_id==null&&p.forked_from_thread_id==null&&
    (p.agent_path==null||p.agent_path==='/root')&&
    (p.source!==null&&codexRoot(p)||p.source==='vscode'&&p.originator==='codex-tui'&&p.thread_source==='user')
}
export function rolloutId(path:string){
  return basename(path,'.jsonl').match(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i)?.[0]
}

type Head={cwd?:string,id?:string,started?:number,root:boolean,dialog:boolean}
const cache=new Map<string,{stamp:string,head?:Head}>()
export function sessionHead(path:string,fileKey?:string):Head|undefined {
  const st=statSync(path)
  if(!st.isFile()||fileKey&&(st.nlink!==1||st.dev+':'+st.ino!==fileKey))return
  const stamp=[st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs].join(':')
  const hit=cache.get(path)
  if(hit?.stamp===stamp)return hit.head
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const current=fstatSync(fd)
    if(!current.isFile()||current.dev!==st.dev||current.ino!==st.ino)return
    const buf=Buffer.allocUnsafe(Math.min(MAX,st.size))
    let n=0
    while(n<buf.length){
      const count=readSync(fd,buf,n,Math.min(32768,buf.length-n),n)
      if(!count)return
      const eol=buf.subarray(n,n+count).indexOf(10)
      if(eol>=0){n+=eol;break}
      n+=count
    }
    const meta=JSON.parse(buf.toString('utf8',0,n))
    const p=meta?.payload,id=p?.id??p?.session_id,fileId=rolloutId(path)
    const head=meta?.type==='session_meta'?{
      cwd:typeof p?.cwd==='string'?p.cwd:undefined,id:typeof id==='string'?id:undefined,
      started:Date.parse(meta.timestamp??p?.timestamp),
      root:codexRoot(p)&&(!fileId||!id||fileId===id),
      dialog:!meta.isSidechain&&dialogMeta(p)&&fileId===id
    }:undefined
    if(cache.size>=4096)cache.delete(cache.keys().next().value!)
    cache.set(path,{stamp,head})
    return head
  }finally{closeSync(fd)}
}

export function sessionCwd(path:string){
  const head=sessionHead(path)
  return head?.root?head.cwd:undefined
}

export async function sessionMeta(fd:FileHandle,size:number){
  const buf=Buffer.allocUnsafe(Math.min(MAX,size))
  let n=0
  while(n<buf.length){
    const {bytesRead}=await fd.read(buf,n,Math.min(65536,buf.length-n),n)
    if(!bytesRead)break
    const eol=buf.subarray(n,n+bytesRead).indexOf(10)
    if(eol>=0)return JSON.parse(buf.toString('utf8',0,n+eol))
    n+=bytesRead
  }
  throw size>MAX?'limit':'incomplete'
}
