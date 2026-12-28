// A filename in message text is not a capability. Only DialogBridge, while
// consuming a proved final speech item, can mint an immutable association.
import type { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats,
} from 'node:fs'
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { ATTACHMENT_LIMIT, NAME_RE } from './constants.ts'
import { outputCitations, removeCitations } from './fileCitations.ts'
import { historyFilePath } from './history.ts'
import { resolveIapeerRoot } from './manifest.ts'
import type { ConsoleMessage } from './server.ts'
import { sanitizeFilename } from './uploads.ts'
import { containsCredential, restricted } from './visibility.ts'

const maxBytes = 50 * 1024 * 1024
const sum = (bytes:Buffer|string) => createHash('sha256').update(bytes).digest('hex')
const digest = /^[a-f0-9]{64}$/
const textTypes = new Set(['.md','.markdown','.txt','.csv','.tsv','.rtf'])
const office = new Set(['.xlsx','.docx','.pptx','.odt','.ods','.odp'])
const pictures = new Set(['.png','.jpg','.jpeg','.webp','.gif'])
const secretName = /(?:^|[-_. ])(?:keys?|id_rsa|id_ed25519|credentials?|tokens?|secrets?|cookies?|passwords?|passwds?|auth|private|api[-_ ]?key)(?:$|[-_. ])/i
const noLinks = constants.O_NONBLOCK |
  // Darwin sys/fcntl.h O_NOFOLLOW_ANY: reject symlinks anywhere in the walk.
  (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW)

type Entry = {name:string; hash?:string}
type Grant = Required<Entry> & {path:string}
type View = {text:string; files:Grant[]; unavailable:string[]}
type Row = {record:string; entries:string}

function label(path:string){
  return sanitizeFilename(path).replace(/[\p{Cc}\p{Cf}":\p{Cs}]/gu,'_')
}
function eligible(m:ConsoleMessage){
  return m.dir==='in' && m.runtime==='codex' && m.intelligence==='artificial' && !m.kind &&
    !m.topic && NAME_RE.test(m.peer) && m.peer!=='iapeer-system' && m.text.includes(':codex-file-citation{')
}

// Both the supervisor's historical identity and the current registry must
// identify a single author. Never infer a home from the peer's name.
function rootFor(env:NodeJS.ProcessEnv,peer:string,cwd?:string){
  cwd=cwd?.replace(/\/+$/,'')
  if(!cwd || !isAbsolute(cwd) || resolve(cwd)!==cwd || realpathSync.native(cwd)!==cwd)return
  const registry=join(resolveIapeerRoot(env),'peers-profiles.json')
  const peers=JSON.parse(readFileSync(registry,'utf8')).peers
  if(!Array.isArray(peers))return
  const matches=peers.filter(p=>p?.personality===peer)
  if(matches.length!==1 || matches[0].cwd?.replace(/\/+$/,'')!==cwd)return
  const root=join(cwd,'output')
  // A peer configured inside another's output tree is not its content.
  for(const other of peers){
    if(other?.personality===peer || typeof other?.cwd!=='string')continue
    const path=resolve(other.cwd)
    if(path===cwd || path===root || path.startsWith(root+sep) || cwd.startsWith(join(path,'output')+sep))return
  }
  return root
}

function supported(bytes:Buffer,ext:string){
  if(textTypes.has(ext)){
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    return !text.includes('\0') && !containsCredential(text)
  }
  if(ext==='.pdf')return bytes.toString('latin1',0,5)==='%PDF-'
  if(office.has(ext))return bytes.readUInt32LE(0)===0x04034b50
  if(ext==='.png')return bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
  if(ext==='.jpg'||ext==='.jpeg')return bytes[0]===255&&bytes[1]===216&&bytes[2]===255
  if(ext==='.gif')return /^GIF8[79]a$/.test(bytes.toString('latin1',0,6))
  return ext==='.webp'&&bytes.toString('latin1',0,4)==='RIFF'&&bytes.toString('latin1',8,12)==='WEBP'
}
function allowed(st:Stats){
  return st.uid===process.getuid?.() && !(st.mode & 0o022)
}
function same(a:Stats,b:Stats){
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.nlink===b.nlink &&
    a.ctimeMs===b.ctimeMs && a.mtimeMs===b.mtimeMs
}

// An old answer may first be indexed after an upgrade. Even then, a file
// created, replaced or modified after that answer must not be attributed
// to it. Never look up this source again to service a download.
function readOutput(root:string,path:string,at:number,budget:number){
  if(!path.startsWith(root+sep)||resolve(path)!==path||!Number.isFinite(at)||at<=0)return
  const parts=path.slice(root.length+1).split(sep)
  const ext=extname(path).toLowerCase()
  if(parts.length>16||parts.some(s=>!s||s[0]==='.'||s!==s.trim()||s.includes(':')||secretName.test(s)))return
  if(!textTypes.has(ext)&&!office.has(ext)&&!pictures.has(ext)&&ext!=='.pdf')return
  if(restricted(path))return
  let dir=root
  for(const part of parts){
    const parent=lstatSync(dir)
    if(!parent.isDirectory()||!allowed(parent))return
    dir=join(dir,part)
  }
  const before=lstatSync(path)
  if(!before.isFile()||!allowed(before)||before.nlink!==1||before.size<1||before.size>budget||
    Math.floor(Math.max(before.ctimeMs,before.mtimeMs,before.birthtimeMs))>at||realpathSync.native(path)!==path)return
  const fd=openSync(path,constants.O_RDONLY|noLinks)
  try{
    if(!same(before,fstatSync(fd))||realpathSync.native(path)!==path)return
    const bytes=Buffer.allocUnsafe(before.size)
    for(let pos=0;pos<bytes.length;){
      const n=readSync(fd,bytes,pos,bytes.length-pos,pos)
      if(!n)return
      pos+=n
    }
    if(!same(before,fstatSync(fd))||!same(before,lstatSync(path))||realpathSync.native(path)!==path)return
    if(supported(bytes,ext))return bytes
  }finally{closeSync(fd)}
}

export class OutputFiles {
  private dir:string
  constructor(private db:Database,private env:NodeJS.ProcessEnv){
    this.dir=join(dirname(historyFilePath(env)),'outputs')
    db.exec('CREATE TABLE IF NOT EXISTS output_files(k TEXT PRIMARY KEY, msg INTEGER NOT NULL, record TEXT NOT NULL, entries TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS output_message ON output_files(msg)')
  }
  private stored(m:ConsoleMessage){
    if(!eligible(m))return
    const row=this.db.query<Row,[number]>(
      'SELECT record,entries FROM output_files f JOIN projection p ON p.k=f.k AND p.msg=f.msg WHERE f.msg=?'
    ).get(m.id)
    if(row && row.record===sum(JSON.stringify(m)))return row
  }
  known(m:ConsoleMessage){return !!this.stored(m)}

  private save(bytes:Buffer){
    const hash=sum(bytes)
    mkdirSync(this.dir,{recursive:true,mode:0o700})
    const dir=lstatSync(this.dir)
    if(!dir.isDirectory()||!allowed(dir)||(dir.mode&0o077)||realpathSync.native(this.dir)!==this.dir)throw Error()
    const temp=join(this.dir,randomUUID())
    try{
      writeFileSync(temp,bytes,{mode:0o600,flag:'wx',flush:true})
      renameSync(temp,join(this.dir,hash))
    }finally{rmSync(temp,{force:true})}
    return hash
  }

  capture(key:string,m:ConsoleMessage,cwd?:string){
    if(!eligible(m)||!digest.test(key)||this.known(m))return
    const citations=outputCitations(m.text)
    if(!citations.length)return
    const proof=this.db.query('SELECT 1 FROM projection WHERE k=? AND msg=?').get(key,m.id)
    if(!proof)return
    // A failed durable append can leave a reservation before the same item
    // retries with a fresh id. Reattach only its exact original snapshot.
    const prior=this.db.query<{msg:number;record:string},[string]>('SELECT msg,record FROM output_files WHERE k=?').get(key)
    if(prior){
      if(prior.record===sum(JSON.stringify({...m,id:prior.msg})))
        this.db.run('UPDATE output_files SET msg=?, record=? WHERE k=?',[m.id,sum(JSON.stringify(m)),key])
      return
    }
    let root:string|undefined
    try{root=rootFor(this.env,m.peer,cwd)}catch{}
    const explicit=m.attachments?.map((path,i)=>label(m.attachmentNames?.[i]||path))??[]
    const entries:Entry[]=[],seen=new Set<string>()
    let budget=maxBytes
    for(const {path} of citations){
      const name=label(path)
      if(seen.has(path)||explicit.includes(name))continue
      if(entries.length+explicit.length>=ATTACHMENT_LIMIT)break
      seen.add(path)
      const entry:Entry={name}
      entries.push(entry)
      if(!root)continue
      try{
        const bytes=readOutput(root,path,Date.parse(m.ts),budget)
        if(!bytes)continue
        budget-=bytes.length
        entry.hash=this.save(bytes)
      }catch{/* Unavailable is also a durable result. Do not try a later file. */}
    }
    this.db.run('INSERT OR IGNORE INTO output_files VALUES(?,?,?,?)',[key,m.id,sum(JSON.stringify(m)),JSON.stringify(entries)])
  }

  view(m:ConsoleMessage,pending=false):View|undefined{
    const row=this.stored(m)
    if(!row&&!pending)return
    const citations=outputCitations(m.text)
    if(!citations.length)return
    const entries:Entry[]=row?JSON.parse(row.entries):citations.slice(0,ATTACHMENT_LIMIT).map(({path})=>({name:label(path)}))
    const files:Grant[]=[],unavailable:string[]=[]
    for(const {name,hash} of entries){
      if(hash&&digest.test(hash))files.push({name,hash,path:join(this.dir,hash)})
      else unavailable.push(name)
    }
    return {text:removeCitations(m.text,citations),files,unavailable}
  }
}
