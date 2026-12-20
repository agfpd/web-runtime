// Run discovery off the HTTP thread. One Codex directory traversal per batch;
// no transcript body or message enters the response from this worker.
import {codexIndex,normalizeCwd,locationStarts,locatePeer,profileRows} from './activity.ts'
declare const self:Worker
self.onmessage=({data:{env,peers}})=>{
  const locations=new Map<string,NonNullable<ReturnType<typeof locatePeer>>>()
  const profiles=profileRows(env)
  const wanted=new Set<string>()
  for(const [peer] of peers){
    const loc=locatePeer(peer,env,profiles)
    if(!loc)continue
    locations.set(peer,loc)
    if(loc.runtimes.includes('codex'))wanted.add(normalizeCwd(loc.cwd))
  }
  const index=wanted.size?codexIndex(env,wanted):new Map<string,string[]>()
  const starts=new Map<string,number[]>()
  for(const [peer,journal] of peers){
    const loc=locations.get(peer)
    if(loc)starts.set(peer,locationStarts(loc,2,env,index,journal))
  }
  self.postMessage(starts)
}
