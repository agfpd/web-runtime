// Native regression, independent of checkout/source imports. The actual
// executable must discover a durable chat, not just serve the embedded HTML.
import {strict as assert} from 'node:assert'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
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
    const cwd=rows[0]!.cwd,rt=peers[0]!.runtimes[0]!
    mkdirSync(cwd)
    const sid=crypto.randomUUID(),file=join(home,'.codex/sessions/rollout-'+sid+'.jsonl')
    const pidFile=join(root,'state/supervisor/codex-echo.pid')
    mkdirSync(dirname(pidFile),{recursive:true})
    write(file,{type:'session_meta',timestamp:ts,payload:{id:sid,cwd}})
    await run(env,async origin=>{
      const get=async(path:string)=>{
        const res=await fetch(origin+'/api/'+path,{signal:AbortSignal.timeout(4000)})
        assert.equal(res.status,200,path)
        return await res.json() as any
      }
      assert.equal((await get('fleet/snapshot')).peers.length,2)
      assert.deepEqual((await get('chat-previews')).previews,[{peer:'echo',dir:'in',id:2,ts,text:'VISIBLE'}])
      // Keep a real file descriptor open in the supervisor's sole child.
      // No process mocks, host sessions or fallback to the newest rollout.
      const supervisor=spawn('/bin/sh',['-c',
        `/bin/sh -c 'exec 3<"$1" || exit 1; echo ready; exec /bin/cat >/dev/null' child "$1"; exit $?`,
        'supervisor',file],{env,stdio:['pipe','pipe','inherit']})
      const closed=once(supervisor,'close')
      try{
        const [ready]=await once(supervisor.stdout,'data',{signal:AbortSignal.timeout(4000)})
        assert.equal(String(ready).trim(),'ready')
        const pid=String(supervisor.pid)
        const start=execFileSync('/bin/ps',['-o','lstart=','-p',pid],{env:{...env,LC_ALL:'C'},encoding:'utf8'}).trim()
        const resetAt=Math.floor(Date.now()/1000)+600
        const sample=(id:string,used_percent:number)=>write(join(home,'.codex/sessions/rollout-'+id+'.jsonl'),
          {type:'session_meta',timestamp:ts,payload:{id,cwd}},
          {type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'token_count',
            rate_limits:{limit_id:'codex',primary:{window_minutes:300,used_percent,resets_at:resetAt}}}})
        sample(sid,13)
        sample(crypto.randomUUID(),79) // same cwd, wrong session
        const limits=async(codex:unknown[])=>{
          assert.deepEqual(await get('codex-limits?peer=echo'),{peer:'echo',windows:codex})
          assert.deepEqual(await get('runtime-limits?peer=echo'),{peer:'echo',codex,claude:[]})
        }
        rt.status='live'
        await limits([])
        writeFileSync(pidFile,pid+' stale')
        await limits([])
        writeFileSync(pidFile,pid+' '+start)
        await limits([{minutes:300,remaining:87,resetAt}])
        rt.status='asleep'
        await limits([])
        console.log('PASS native limits: unbound, stale PID, live bound 87%, asleep; legacy and runtime APIs')
      }finally{
        supervisor.stdin.end()
        assert.equal((await closed)[0],0)
      }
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
