import { constants, closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { NAME_RE } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'

export function avatar(peer:string,env:NodeJS.ProcessEnv):Buffer|null {
  if(!NAME_RE.test(peer))return null
  try {
    const root=realpathSync(resolveIapeerRoot(env))
    const rows=JSON.parse(readFileSync(join(root,'peers-profiles.json'),'utf8')).peers.filter((p:any)=>p.personality===peer)
    if(rows.length!==1)return null
    const entry=rows[0]
    let profile=entry
    try {
      profile=JSON.parse(readFileSync(join(entry.cwd,'.iapeer','peer-profile.json'),'utf8'))
      if(profile.personality && profile.personality!==peer)return null
    } catch(e:any) { if(e.code!=='ENOENT')return null }
    const name=profile.interfaces?.telegram?.bot_username
    if(typeof name!=='string')return null
    const key=name.trim().replace(/^@/,'').toLowerCase()
    if(!/^[a-z][a-z0-9_]{3,30}[a-z0-9]$/.test(key))return null
    const dir=join(root,'state','telegram-runtime','avatars')
    if(realpathSync(dir)!==dir||(statSync(dir).mode&0o077))return null
    const fd=openSync(join(dir,key+'.jpg'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try {
      const st=fstatSync(fd)
      if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||st.size<4||st.size>256*1024||
        Date.now()-st.mtimeMs>86400000||st.mtimeMs>Date.now()+1000)return null
      const b=Buffer.allocUnsafe(st.size)
      if(readSync(fd,b,0,b.length,0)!==b.length||b.readUInt16BE(0)!==0xffd8||b.readUInt16BE(st.size-2)!==0xffd9)return null
      return b
    } finally {closeSync(fd)}
  } catch {return null}
}

// The daemon owns activity. Its bounded log supplies time only, never a
// working claim. Missing/rotated evidence means "working" without a clock.
export function turnStarts(env:NodeJS.ProcessEnv){
  const starts=new Map<string,number>()
  try{
    const fd=openSync(join(resolveIapeerRoot(env),'logs','iapeer','turns.log'),'r')
    try{
      const size=fstatSync(fd).size, buf=Buffer.allocUnsafe(Math.min(size,128*1024))
      const n=readSync(fd,buf,0,buf.length,size-buf.length)
      const lines=buf.toString('utf8',0,n).split('\n')
      if(size>buf.length)lines.shift()
      lines.pop()
      for(const line of lines){
        const fields=Object.fromEntries(line.split(' ').map(x=>x.split('=')))
        const key=fields.personality+':'+fields.runtime
        const at=Number(fields.at)
        if(fields.ev==='turn-started'&&Number.isSafeInteger(at)&&at>0&&at<=Date.now())starts.set(key,at)
        else starts.delete(key)
      }
    } finally {closeSync(fd)}
  }catch{}
  return starts
}

export function windows(rows:any[],now=Date.now()){
  for(let i=rows.length-1;i>=0;i--){
    const row=rows[i], p=row?.payload
    if(row?.type!=='event_msg'||p?.type!=='token_count'||p.rate_limits?.limit_id!=='codex')continue
    const ts=Date.parse(row.timestamp)
    if(!Number.isFinite(ts)||ts>now+1000)return []
    const slots=[p.rate_limits.primary,p.rate_limits.secondary]
    return [300,10080].flatMap(minutes=>{
      const matching=slots.filter(w=>w?.window_minutes===minutes)
      if(matching.length!==1)return []
      const {used_percent:used,resets_at:resetAt}=matching[0]
      if(!Number.isFinite(used)||used<0||used>100||!Number.isSafeInteger(resetAt)||
        resetAt*1000<=Math.max(now,ts)||resetAt*1000>ts+minutes*60000)return []
      return [{minutes,remaining:Math.floor(100-used),resetAt}]
    })
  }
  return []
}
