import {test,expect} from 'bun:test'
import {mkdtempSync,writeFileSync,rmSync,realpathSync,mkdirSync,utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {claudeSample,codexSample} from '../src/runtimeLimits.ts'

test('only the matched session, its cwd and this launch can contribute quota',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'limits-')))
  try{
    const sid=crypto.randomUUID(),start=Date.now()-2000,child={pid:123,start,token:'test'}
    const reset=Math.floor(Date.now()/1000)+900
    const session=join(root,'sessions','123.json'),file=join(root,'state-'+sid+'.json')
    const put=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data)+'\n')
    mkdirSync(join(root,'sessions'))
    put(session,{pid:child.pid,cwd:root,sessionId:sid})
    const data={session_id:sid,cwd:root,rate_limits:{
      five_hour:{used_percentage:12.1,resets_at:reset},seven_day:{used_percentage:33,resets_at:1}
    }}
    put(file,data)
    put(join(root,'state.json'),data)
    const sample=()=>claudeSample(root,root,root,child)
    expect(sample()).toEqual([{minutes:300,remaining:87,resetAt:reset}])
    put(file,{...data,session_id:crypto.randomUUID()})
    expect(sample()).toEqual([])
    put(file,{...data,cwd:tmpdir()})
    expect(sample()).toEqual([])
    put(file,data);utimesSync(file,1,1)
    expect(()=>sample()).toThrow()
    const rollout=join(root,'rollout-'+sid+'.jsonl')
    const rows=(id:string,cwd:string)=>writeFileSync(rollout,[
      {type:'session_meta',payload:{id,cwd}},
      {type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'token_count',rate_limits:{
        limit_id:'codex',primary:{used_percent:22,window_minutes:300,resets_at:reset}
      }}}
    ].map(o=>JSON.stringify(o)).join('\n')+'\n')
    rows(sid,root)
    expect(codexSample(rollout,root,start)).toEqual([{minutes:300,remaining:78,resetAt:reset}])
    expect(codexSample(rollout,root,Date.now()+1000)).toEqual([])
    rows(crypto.randomUUID(),root)
    expect(codexSample(rollout,root,start)).toEqual([])
    rows(sid,tmpdir())
    expect(codexSample(rollout,root,start)).toEqual([])
  }finally{rmSync(root,{recursive:true,force:true})}
})
