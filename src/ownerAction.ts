import {createHash,createHmac,timingSafeEqual} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,realpathSync} from 'node:fs'
import {dirname,isAbsolute} from 'node:path'

const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const sign=(key:Buffer,s:string)=>createHmac('sha256',key).update(s).digest()

// This is server-to-server only. A browser header, loopback address or
// persistent Detailed preference is never evidence of owner authorization.
export class OwnerActions {
  private used=new Map<string,number>()
  constructor(private file?:string){}
  private key(){
    const file=this.file
    if(!file||!isAbsolute(file))return
    try{
      if(realpathSync(file)!==file)return
      const dir=lstatSync(dirname(file)),uid=process.getuid!()
      if(!dir.isDirectory()||dir.uid!==uid||(dir.mode&0o7777)!==0o700)return
      const fd=openSync(file,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
      try{
        const st=fstatSync(fd)
        if(!st.isFile()||st.nlink!==1||st.uid!==uid||(st.mode&0o7777)!==0o600||st.size!==64)return
        const hex=readFileSync(fd,'latin1')
        if(/^[a-f0-9]{64}$/.test(hex)&&!/^0+$/.test(hex))return Buffer.from(hex,'hex')
      }finally{closeSync(fd)}
    }catch{}
  }
  get enabled(){return !!this.key()}
  verify(header:string,body:string){
    const parts=/^v1\.(\d{10})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(header)
    if(!parts)return
    const [,ts,nonce,mac]=parts as unknown as [string,string,string,string]
    const now=Math.floor(Date.now()/1000),expires=Number(ts)+15
    if(Math.abs(now-Number(ts))>15)return
    const key=this.key()
    if(!key||!timingSafeEqual(Buffer.from(mac,'hex'),sign(key,['v1',ts,nonce,digest(body)].join('\n'))))return
    for(const [id,end] of this.used)if(end<now)this.used.delete(id)
    if(this.used.has(nonce)||this.used.size>=4096)return
    this.used.set(nonce,expires)
    return (data:object,recipient='')=>{
      const text=JSON.stringify(data)
      if(Buffer.byteLength(text)>16*1024*1024)return new Response(null,{status:413})
      if(Math.floor(Date.now()/1000)>expires||!this.key()?.equals(key))return new Response(null,{status:403})
      const proof=sign(key,['response-v1',nonce,recipient,digest(text)].join('\n')).toString('hex')
      return new Response(text,{headers:{'Content-Type':'application/json','Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff','X-Owner-Action':'v1.'+nonce+'.'+proof,
        ...(recipient?{'X-Owner-Recipient':recipient}:{})}})
    }
  }
}
