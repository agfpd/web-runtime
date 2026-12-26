// Direct console only. Gate has its own authenticated staging area and
// sends ordinary multipart to Web on commit. No preview/read/list route.
import {createHash} from 'node:crypto'
import {CHAT_ID} from './sendReceipts.ts'
import {NAME_RE} from './constants.ts'

const PART=512*1024, LIMIT=50*1024*1024, TTL=30*60_000
// Staging checks routing signatures only. Decoding requires a separate
// authenticated request on a committed, hash-verified message.
export function videoKind(b:Buffer){
  if(b.length>=4&&b.readUInt32BE(0)===0x1a45dfa3)return 'webm'
  if(b.length<12||b.toString('latin1',4,8)!=='ftyp')return ''
  return /^(isom|iso[2-9]|mp4[12]|qt  |avc1|M4V |MSNV|dash)$/.test(b.toString('latin1',8,12))?'iso':''
}
type Item={key:string,owner:string,peer:string,data:Buffer,next:number,until:number,ext?:string}
const reply=(status:number,next?:number)=>new Response(next===undefined?null:JSON.stringify({next}),{
  status,headers:{'Cache-Control':'no-store','Content-Type':'application/json'}
})
function scope(req:Request){
  const h=req.headers,owner=h.get('x-session-family')||'',peer=h.get('x-iapeer-peer')||''
  if(!CHAT_ID.test(owner)||!NAME_RE.test(peer)||peer==='iapeer-system'||
     h.get('sec-fetch-site')!=='same-origin'||h.get('origin')!==new URL(req.url).origin)return
  return {owner,peer}
}

export class PhotoStage {
  private photos=new Map<string,Item>()
  private closed=new Map<string,number>()
  private sweep=setInterval(()=>this.expire(),15000).unref()
  private stopped=false
  constructor(private now=Date.now){}
  stop(){
    clearInterval(this.sweep)
    this.stopped=true
    this.photos.clear();this.closed.clear()
  }
  private expire(){
    const now=this.now()
    for(const [id,item] of this.photos)if(item.until<=now)this.photos.delete(id)
    for(const [id,until] of this.closed)if(until<=now)this.closed.delete(id)
  }
  private remove(id:string){
    this.photos.delete(id)
    this.closed.set(id,this.now()+240000)
  }
  async part(req:Request,cancel:boolean){
    const who=scope(req),h=req.headers,id=h.get('x-chat-id')||'',digest=h.get('x-upload-sha256')||''
    const kind=h.get('x-upload-kind')
    const size=Number(h.get('x-upload-size')),offset=Number(h.get('x-upload-offset')),len=Number(h.get('content-length'))
    if(!who||req.method!=='POST'||new URL(req.url).search||h.get('x-owner')!=='1'||!CHAT_ID.test(id)||
       !/^[0-9a-f]{64}$/.test(digest)||(kind!=='photo'&&kind!=='video')||size<1||size>LIMIT||
       !Number.isInteger(size)||String(size)!==h.get('x-upload-size'))return reply(403)
    if(cancel?(h.get('content-type')!=='application/json'||len!==2||h.has('x-upload-offset')):
       (h.get('content-type')!=='application/octet-stream'||String(offset)!==h.get('x-upload-offset')||
        offset<0||offset%PART!==0||offset>=size||len!==Math.min(PART,size-offset)))return reply(400)
    const body=await req.arrayBuffer().catch(()=>null)
    if(!body||body.byteLength!==len||this.stopped)return reply(400)
    const bytes=Buffer.from(body)
    this.expire()
    const key=JSON.stringify([who.owner,who.peer,kind,size,digest])
    let item=this.photos.get(id)
    if(item&&item.key!==key)return reply(409)
    if(cancel){
      if(bytes.toString()!=='{}')return reply(400)
      if(new URL(req.url).pathname==='/api/photo-check')return item?(item.ext?reply(204):reply(200,item.next)):reply(this.closed.has(id)?409:410)
      if(!item&&this.closed.size>=1024)return reply(429)
      this.remove(id)
      return reply(204)
    }
    if(this.closed.has(id))return reply(409)
    if(!item){
      if(offset)return reply(409)
      let reserved=size
      for(const row of this.photos.values())reserved+=row.data.length
      if(reserved>LIMIT||this.photos.size>=40||this.closed.size>=1024)return reply(429)
      item={key,...who,data:Buffer.alloc(size),next:0,until:0}
      this.photos.set(id,item)
    }
    if(offset!==item.next){
      return offset<item.next&&item.data.subarray(offset,offset+len).equals(bytes)?reply(200,offset+len):reply(409)
    }
    bytes.copy(item.data,offset)
    item.next+=len;item.until=this.now()+TTL
    if(item.next===size){
      const b=item.data
      item.ext=kind==='video'?videoKind(b):b[0]===255&&b[1]===216&&b[2]===255?'jpg':
        b.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'png':''
      if(!item.ext||createHash('sha256').update(b).digest('hex')!==digest){
        this.remove(id);return reply(422)
      }
    }
    return reply(200,item.next)
  }
  async resolve(req:Request,peer:string,files:File[]){
    const who=scope(req)
    if(!who||who.peer!==peer||!CHAT_ID.test(req.headers.get('x-chat-id')||''))return
    const ids=new Map<number,string>()
    const videos=new Map<number,string>()
    for(const [i,file] of files.entries()){
      if(!file.name.startsWith('.stage-'))continue
      const match=/^\.stage-([a-f0-9-]+)\.(?:jpg|png|video-(.+))$/u.exec(file.name)
      if(match?.[2]){
        const name=match[2]
        if(name.length>80||name!==name.trim()||name.startsWith('.')||/[\p{Cc}\p{Cf}\/\\":]/u.test(name))return
        videos.set(i,name)
      }
      // Bun may replace octet-stream with a type inferred from the suffix.
      if(!match||!CHAT_ID.test(match[1]!)||file.size!==1||await file.text()!=='1')return
      ids.set(i,match[1]!)
    }
    if(!ids.size||new Set(ids.values()).size!==ids.size)return
    // No await between checking the complete batch and consuming it.
    this.expire()
    const out=files.slice()
    for(const [i,id] of ids){
      const item=this.photos.get(id)
      if(!item?.ext||item.owner!==who.owner||item.peer!==peer)return
      const name=videos.get(i)
      if(name){
        if(item.ext==='webm'?!/\.webm$/i.test(name):item.ext!=='iso'||!/\.(mp4|mov|m4v)$/i.test(name))return
        out[i]=new File([new Uint8Array(item.data)],name,{type:'application/octet-stream'})
        continue
      }
      if(!['jpg','png'].includes(item.ext)||!files[i]!.name.endsWith('.'+item.ext))return
      out[i]=new File([new Uint8Array(item.data)],'photo.'+item.ext,{type:item.ext==='jpg'?'image/jpeg':'image/png'})
    }
    if(out.reduce((n,f)=>n+f.size,0)>LIMIT)return
    for(const id of ids.values())this.remove(id)
    return out
  }
}
