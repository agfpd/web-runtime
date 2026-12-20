// Native regression, independent of checkout/source imports. The actual
// executable must discover a durable chat, not just serve the embedded HTML.
import {strict as assert} from 'node:assert'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {dirname,join} from 'node:path'

export async function verifyDirectory(base:NodeJS.ProcessEnv,run:(env:NodeJS.ProcessEnv,check:(origin:string)=>Promise<void>)=>Promise<void>){
  const home=mkdtempSync('/private/tmp/web-dir-')
  const root=join(home,'root'),socket=join(home,'hints')
  const env={...base,HOME:home,IAPEER_ROOT:root,WEB_RUNTIME_GATE_PUSH_SOCKET:socket}
  const write=(path:string,...items:unknown[])=>{
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,items.map(x=>JSON.stringify(x)).join('\n')+'\n')
  }
  const now=Date.now(),ts=new Date(now).toISOString()
  const rows=['echo','alpha','other'].map(personality=>({personality,cwd:join(home,personality),intelligence:'artificial',default_runtime:'codex'}))
  const peers=rows.slice(0,2).map(p=>({...p,runtimes:[{runtime:'codex',status:'asleep'}]}))
  const fleet=Bun.serve({port:0,hostname:'127.0.0.1',fetch(req){
    return new URL(req.url).pathname==='/fleet/v1/snapshot'?Response.json({peers}):new Response(null,{status:404})
  }})
  try{
    write(join(root,'state/iapeer/router.json'),{tcp:'http://127.0.0.1:'+fleet.port,fleet:1})
    write(join(root,'peers-profiles.json'),{peers:rows})
    write(join(root,'runtimes/web/history/messages.jsonl'),
      {peer:'alpha',id:1,ts:new Date(1000).toISOString(),dir:'in',text:'EXPIRED'},
      {peer:'echo',id:2,ts,dir:'in',text:'VISIBLE'},
      {peer:'other',id:3,ts,dir:'in',text:'EXCLUDED'})
    for(const p of rows)write(join(home,'.codex/sessions/rollout-'+p.personality+'.jsonl'),
      {type:'session_meta',timestamp:new Date(now-5000).toISOString(),payload:{cwd:p.cwd}},
      {type:'event_msg',timestamp:ts,payload:{type:'token_count',rate_limits:{limit_id:'codex',primary:{window_minutes:300,used_percent:13,resets_at:Math.floor(now/1000)+600}}}})
    await run(env,async origin=>{
      const get=async(path:string)=>{
        const res=await fetch(origin+'/api/'+path,{signal:AbortSignal.timeout(4000)})
        assert.equal(res.status,200,path)
        return await res.json() as any
      }
      assert.equal((await get('fleet/snapshot')).peers.length,2)
      assert.deepEqual((await get('chat-previews')).previews,[{peer:'echo',dir:'in',id:2,ts,text:'VISIBLE'}])
      assert.equal((await get('codex-limits?peer=echo')).windows[0]?.remaining,87)
      assert.equal((await get('detail-mode')).enabled,false)
      const streams=[
        [origin+'/api/activity/summary','event: summary'],
        [origin+'/api/stream?after=1','VISIBLE'],
        ['http://localhost/api/gate-push/events',': ready']
      ]
      for(const [url,marker] of streams){
        const res=await fetch(url,{signal:AbortSignal.timeout(4000),...(url.startsWith('http://localhost/')?{unix:socket}:{})})
        const reader=res.body!.getReader()
        try{
          let text=''
          while(!text.includes(marker)){
            const {done,value}=await reader.read()
            assert(!done&&text.length<4096,url)
            text+=new TextDecoder().decode(value)
          }
          if(marker===': ready')assert(!text.includes('VISIBLE'))
        }finally{await reader.cancel()}
      }
      console.log('PASS native directory worker, scoped previews, limits, Standard, summary, replay and private push readiness')
    })
  }finally{
    fleet.stop(true)
    rmSync(home,{recursive:true,force:true})
  }
}
