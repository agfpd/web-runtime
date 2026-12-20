// Discovery runs on the HTTP thread. Read only session_meta, not a potentially
// multi-GB transcript. Cache identity, not prompts or whole metadata objects.
import {closeSync,openSync,readSync,statSync} from 'node:fs'
import type {FileHandle} from 'node:fs/promises'

const MAX=1024*1024
const cache=new Map<string,{stamp:string,cwd?:string}>()
export function sessionCwd(path:string):string|undefined {
  const st=statSync(path)
  if(!st.isFile())return
  const stamp=[st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs].join(':')
  const hit=cache.get(path)
  if(hit?.stamp===stamp)return hit.cwd
  const fd=openSync(path,'r')
  try{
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
    const cwd=meta?.payload?.cwd??meta?.cwd
    if(cache.size>=4096)cache.delete(cache.keys().next().value!)
    cache.set(path,{stamp,cwd:typeof cwd==='string'?cwd:undefined})
    return cache.get(path)?.cwd
  }finally{closeSync(fd)}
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
