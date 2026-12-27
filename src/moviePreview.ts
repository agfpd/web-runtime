import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {open, unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {isAbsolute, join} from 'node:path'
import {videoKind} from './photoStage.ts'
import {pixels} from './rasterPreview.ts'

// Do not resolve a decoder from the working directory or an inherited PATH.
// A missing, disabled or incompatible decoder leaves the original available
// for explicit download. Never pass names, handles or credentials to it.
export function movieDecoder(env:NodeJS.ProcessEnv) {
  const bin=env.WEB_RUNTIME_FFMPEG?.trim()
  if(bin)return isAbsolute(bin)?bin:undefined
  return ['/opt/homebrew/bin/ffmpeg','/usr/local/bin/ffmpeg','/usr/bin/ffmpeg'].find(p=>existsSync(p))
}

export function movieFormat(name:string,prefix:Buffer) {
  const kind=videoKind(prefix)
  if(kind==='iso'&&/\.(mp4|mov|m4v)$/i.test(name))return 'mov'
  if(kind==='webm'&&/\.webm$/i.test(name))return 'matroska'
}

// Read ONE frame from an immutable snapshot. Non-faststart phone videos
// need a seekable descriptor (moov after mdat). Unlink before writing any
// bytes, and never reopen the journal path or allow file/network inputs.
export async function moviePreview(bin:string,format:'mov'|'matroska',bytes:Buffer,signal:AbortSignal,count:number,thumb=false){
  if(signal.aborted)return
  const path=join(tmpdir(),randomUUID())
  const fh=await open(path,'wx+',0o600)
  try{
    await unlink(path)
    for(let i=0;i<bytes.length;){
      if(signal.aborted)return
      const {bytesWritten}=await fh.write(bytes,i,bytes.length-i,i)
      if(!bytesWritten)return
      i+=bytesWritten
    }
    if(signal.aborted)return
    const edge=Math.min(thumb?512:640,Math.floor(Math.sqrt(5000000/Math.max(count,1))))
    const args=[
      '-nostdin','-loglevel','error','-max_alloc','100663296','-filter_threads','1',
      '-protocol_whitelist','fd','-f',format,'-max_pixels','16777216','-threads','1',
      '-codec_whitelist','h264,hevc,vp8,vp9,av1,libdav1d,mpeg4',
      '-i','fd:','-map','0:V:0','-frames:v','1','-map_metadata','-1',
      '-vf',`scale=${edge}:${edge}:force_original_aspect_ratio=decrease:reset_sar=1`,
      '-threads','1','-pix_fmt','rgb24','-c:v','png','-f','image2pipe','pipe:1',
    ]
    return await new Promise<Buffer|undefined>(resolve=>{
      const decoder=spawn(bin,args,{env:{PATH:'/usr/bin:/bin'},cwd:'/',stdio:[fh.fd,'pipe','ignore']})
      let failed=false
      const kill=()=>{failed=true;decoder.kill('SIGKILL')}
      const timer=setTimeout(kill,6500)
      signal.addEventListener('abort',kill,{once:true})
      const chunks:Buffer[]=[]
      let size=0
      decoder.stdout?.on('data',(chunk:Buffer)=>{
        size+=chunk.length
        if(size>2*1024*1024)kill()
        else chunks.push(chunk)
      })
      decoder.stdout?.on('error',kill)
      const done=(status:number|null)=>{
        signal.removeEventListener('abort',kill)
        clearTimeout(timer)
        resolve(status===0&&!failed&&!signal.aborted?pixels(Buffer.concat(chunks),edge):undefined)
      }
      decoder.once('error',()=>done(null))
      decoder.once('close',done)
    })
  }finally{await fh.close()}
}
