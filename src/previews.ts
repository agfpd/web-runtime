import type {ConsoleMessage} from './server.ts'
import type {HistoryStore} from './history.ts'
import {opencodeJournalPath} from './opencode.ts'
import {restricted} from './visibility.ts'

function ordinary(r:ConsoleMessage){
  return !r.kind&&!r.attachments?.length&&!r.attachmentNames?.length&&!r.attachmentHashes?.length&&
          r.runtime!=='core'&&r.topic!=='delivery-acceptance'&&['in','out'].includes(r.dir)&&typeof r.text==='string'&&
          !r.text.includes(':codex-file-citation{')&&r.text.trim()&&!r.text.trimStart().startsWith('/')
}
type Starts=Map<string,number[]>
export function discover(peers:string[],env:NodeJS.ProcessEnv):Promise<Starts>{
  return new Promise(resolve=>{
    // The second entry point is emitted as JS inside a standalone Bun
    // executable. Resolve relative to the bundle, never the caller's cwd.
    const entry=import.meta.path.endsWith('.ts')?'./previewWorker.ts':'./previewWorker.js'
    const worker=new Worker(new URL(entry,import.meta.url).href)
    const finish=(rows:Starts)=>{
      clearTimeout(timer)
      worker.terminate()
      resolve(rows)
    }
    const timer=setTimeout(()=>finish(new Map()),1800)
    worker.onerror=()=>finish(new Map())
    worker.onmessage=e=>finish(e.data)
    worker.postMessage({env:{HOME:env.HOME,IAPEER_ROOT:env.IAPEER_ROOT,CODEX_HOME:env.CODEX_HOME},peers:peers.map(p=>[p,opencodeJournalPath(p)])})
  })
}
export function previewService(env:NodeJS.ProcessEnv,store?:HistoryStore,lookup?:(peer:string,count:number,env:NodeJS.ProcessEnv)=>number[]){
  let allowed=new Set<string>(),until=0
  let active:Promise<Starts>|undefined
  return {
    fleet(peers:any[]){
      allowed=new Set((Array.isArray(peers)?peers:[]).filter(p=>p?.intelligence==='artificial'&&typeof p.personality==='string'&&/^[a-z][a-z0-9-]{0,31}$/.test(p.personality)).map(p=>p.personality))
      until=Date.now()+90000
    },
    live(m:ConsoleMessage){
      return Date.now()<=until&&allowed.has(m.peer)&&ordinary(m)&&!restricted(m.text)?{previewSafe:true}:{}
    },
    async list(){
      if(!store||Date.now()>until)return []
      const peers=[...store.previewRows(allowed).keys()]
      if(!peers.length)return []
      active??=(lookup?Promise.resolve(new Map(peers.map(p=>[p,lookup(p,2,env)]))):discover(peers,env)).finally(()=>{active=undefined})
      const starts=await active
      if(Date.now()>until)return []
      const result=[]
      for(const [peer,rows] of store.previewRows(allowed)){
        const cutoff=starts.get(peer)?.at(-1)
        if(!cutoff||!Number.isFinite(cutoff)||cutoff<0)continue
        const m=rows.find(r=>Date.parse(r.ts)>=cutoff&&ordinary(r))
        if(!m||!Number.isSafeInteger(m.id)||m.id<=0||restricted(m.text))continue
        result.push({peer,dir:m.dir,id:m.id,ts:new Date(m.ts).toISOString(),text:Array.from(m.text.trim().replace(/\s+/g,' ').slice(0,321)).slice(0,160).join('')})
      }
      return result
    }
  }
}
