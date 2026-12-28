import { createHash, createHmac, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { ATTACHMENT_LIMIT, NAME_RE } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import { inboxDir, sanitizeFilename } from './uploads.ts'
import type { ConsoleMessage } from './server.ts'
import type { DialogBridge } from './dialogBridge.ts'
import { rasterHeader, rasterPreview } from './rasterPreview.ts'
import { movieDecoder, movieFormat, moviePreview } from './moviePreview.ts'
import { pdfPreview } from './pdfPreview.ts'

const sha = /^[a-f0-9]{64}$/
const max = 50 * 1024 * 1024
const miss = () => new Response(null,{status:404,headers:{'cache-control':'no-store'}})

// Bind a reference exclusively to a message already in the journal. No path
// lookup from user input, no disk I/O while listing history, no legacy TOFU.
export function ownerFiles(owner:string, env:NodeJS.ProcessEnv, lookup:(id:number)=>ConsoleMessage|undefined,
    dialog?:Pick<DialogBridge,'outputs'|'pendingOutput'>) {
  const key = randomBytes(32)
  const spool = join(resolveIapeerRoot(env),'state','iapeer','attachments',owner)
  const inbox = inboxDir(env)
  let active = 0
  let previewing = false
  function grant(m:ConsoleMessage,index:number,path:string,hash:string,name:string) {
    const token=createHmac('sha256',key).update(JSON.stringify([
      owner,m.peer,m.id,m.dir,m.ts,m.chatId,index,path,hash,name,
    ])).digest('hex')
    return {path,hash,handle:{index,name,token}}
  }
  function resolve(m:ConsoleMessage,index:number,output=dialog?.outputs.view(m)) {
    if (index >= ATTACHMENT_LIMIT || m.kind ||
        !NAME_RE.test(m.peer) || m.peer === 'iapeer-system' || m.runtime === 'core' ||
        m.topic === 'delivery-acceptance' || !NAME_RE.test(owner)) return
    const count=m.attachments?.length??0
    if(index>=count){
      const file=output?.files[index-count]
      if(file)return grant(m,index,file.path,file.hash,file.name)
      return
    }
    const path = m.attachments?.[index]
    if (!path || typeof path !== 'string')return
    const base = basename(path), bucket = basename(dirname(path))
    if (!base || base==='.' || base==='..') return
    let hash:string|undefined
    if (m.dir === 'in' && path===join(spool,bucket,base)) {
      hash=bucket
    } else if (m.dir==='out' && /^\d{4}-\d{2}$/.test(bucket) && path===join(inbox,bucket,base)) {
      hash=m.attachmentHashes?.[index]
    }
    if (!hash || !sha.test(hash)) return
    const name=sanitizeFilename(m.attachmentNames?.[index] || base).replace(/[\p{Cc}\p{Cf}":]/gu,'_').replace(/[\uD800-\uDFFF]/gu,'_')
    return grant(m,index,path,hash,name)
  }
  function project(m:ConsoleMessage) {
    // A handle is never a stored field. Recompute on every projection,
    // including records imported from older or differently shaped journals.
    const pending=dialog?.pendingOutput(m)
    const output=dialog?.outputs.view(m,pending)
    const count=(Array.isArray(m.attachments)?m.attachments.length:0)+(output?.files.length??0)
    if(!count&&!output&&!('files' in m||'unavailableFiles' in m||'outputPending' in m))return m
    const {files:_f,unavailableFiles:_u,outputPending:_p,...record}=m as ConsoleMessage&
      {files?:unknown;unavailableFiles?:unknown;outputPending?:unknown}
    const files=[]
    for(let i=0;i<Math.min(count,ATTACHMENT_LIMIT);i++){
      const file=resolve(m,i,output)
      if(file)files.push(file.handle)
    }
    const projected=output?{...record,text:output.text,
      ...(output.unavailable.length?{unavailableFiles:output.unavailable}:{}),
      ...(pending?{outputPending:true}:{})}:record
    return files.length ? {...projected,files} : projected
  }
  async function download(req:Request,url:URL) {
    const match=/^\/api\/owner-file\/([a-z][a-z0-9-]{0,31})\/([1-9]\d{0,15})\/(0|[1-9]\d?)\/([a-f0-9]{64})$/.exec(url.pathname)
    // Exact opt-in only. All previews share one decoder slot and all grant checks.
    const sizeOnly=url.search==='?size=1'
    const thumb=url.search==='?thumb=1'
    const page=/^\?page=[1-9]\d{0,4}$/.test(url.search)?Number(url.search.slice(6)):0
    const preview=!!page||thumb||url.search==='?preview=1'
    if (!match || req.method!=='GET' || (url.search&&!preview&&!sizeOnly) || req.headers.has('range') ||
        match[1]!==req.headers.get('x-iapeer-peer') || !Number.isSafeInteger(Number(match[2]))) return miss()
    const m=lookup(Number(match[2]))
    if (!m || m.peer!==match[1] || m.id!==Number(match[2])) return miss()
    const file=resolve(m,Number(match[3]))
    if (!file || file.handle.token!==match[4] || (page&&!/\.pdf$/i.test(file.handle.name))) return miss()
    if (active>=2 || (preview&&previewing)) return new Response(null,{status:429,headers:{'cache-control':'no-store'}})
    if(preview)previewing=true
    active++
    try {
      if(await realpath(file.path)!==file.path)return miss()
      const fh=await open(file.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try {
        const stat=await fh.stat()
        if(!stat.isFile() || stat.nlink!==1 || stat.size>max || stat.size<=0)return miss()
        // Display hint only: never read the payload or authorize a subsequent
        // download from this stat. The original still needs full verification.
        if(sizeOnly){
          if(req.signal.aborted||lookup(m.id)!==m)return miss()
          return new Response(null,{status:200,headers:{
            'content-length':'0','x-file-size':String(stat.size),'cache-control':'private, no-store',
            'content-security-policy':"default-src 'none'; sandbox",'x-content-type-options':'nosniff',
          }})
        }
        // Only return the immutable verified snapshot, never reopen by path.
        let movie:{format:'mov'|'matroska',bin:string}|undefined
        if(preview&&!page){
          const prefix=Buffer.alloc(12)
          if((await fh.read(prefix,0,12,0)).bytesRead!==12)return miss()
          const format=movieFormat(file.handle.name,prefix)
          if(format){
            const bin=movieDecoder(env)
            if(!bin)return miss()
            movie={format,bin}
          }else if(stat.size>16*1024*1024||!rasterHeader(prefix))return miss()
          if(req.signal.aborted)return miss()
        }
        const bytes=new Uint8Array(stat.size)
        let offset=0
        while(offset<bytes.length){
          if(req.signal.aborted)return miss()
          const {bytesRead}=await fh.read(bytes,offset,Math.min(262144,bytes.length-offset),offset)
          if(!bytesRead)return miss()
          offset+=bytesRead
        }
        if(createHash('sha256').update(bytes).digest('hex')!==file.hash || lookup(m.id)!==m)return miss()
        if(preview){
          const count=(m.attachments?.length??0)+(dialog?.outputs.view(m)?.files.length??0)
          const pdf=page?await pdfPreview(Buffer.from(bytes.buffer),req.signal,page):undefined
          const image=page?pdf?.image:movie
            ?await moviePreview(movie.bin,movie.format,Buffer.from(bytes.buffer),req.signal,count,thumb)
            :await rasterPreview(Buffer.from(bytes.buffer),req.signal,count,thumb)
          if(!image||req.signal.aborted||lookup(m.id)!==m)return miss()
          return new Response(new Uint8Array(image),{headers:{
            'content-length':String(image.length),'content-type':'application/octet-stream','cache-control':'private, no-store',
            'content-disposition':'attachment; filename="preview.png"','x-photo-preview':'png',
            ...(pdf?{'x-pdf-pages':String(pdf.pages)}:{}),
            'content-security-policy':"default-src 'none'; sandbox",'x-content-type-options':'nosniff',
          }})
        }
        return new Response(bytes,{headers:{
          'content-length':String(bytes.byteLength),'content-type':'application/octet-stream','cache-control':'private, no-store',
          'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.handle.name).replace(/['()*]/g,x=>'%'+x.charCodeAt(0).toString(16)),
          'content-security-policy':"default-src 'none'; sandbox",'x-content-type-options':'nosniff',
        }})
      } finally {await fh.close()}
    } catch {return miss()} finally {active--;if(preview)previewing=false}
  }
  return {project,download}
}
