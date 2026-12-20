import { test, expect } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, symlinkSync, utimesSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { avatar, windows } from '../src/panel.ts'
import { ActivityEngine, codexTranscriptPath } from '../src/activity.ts'

function temp(run:(root:string)=>void){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'web-panel-')))
  try {run(root)} finally {rmSync(root,{recursive:true,force:true})}
}

test('avatar follows current passport and rejects symlink, stale and missing photos',()=>temp(root=>{
  const env={IAPEER_ROOT:root}
  const dir=root+'/state/telegram-runtime/avatars',file=dir+'/demo_bot.jpg'
  mkdirSync(dir,{recursive:true,mode:0o700})
  mkdirSync(root+'/.iapeer')
  const bind=(name:string)=>({interfaces:{telegram:{bot_username:name}}})
  writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers:[{personality:'demo',cwd:root,...bind('@DEMO_bot')}]}))
  expect(avatar('demo',env)).toBeNull()
  const bytes=Buffer.from([255,216,1,2,255,217])
  writeFileSync(file,bytes,{mode:0o600})
  expect(avatar('demo',env)).toEqual(bytes)
  expect(avatar('../demo',env)).toBeNull()
  utimesSync(file,1,1)
  expect(avatar('demo',env)).toBeNull()
  unlinkSync(file)
  writeFileSync(dir+'/other.jpg',bytes,{mode:0o600})
  symlinkSync('other.jpg',file)
  expect(avatar('demo',env)).toBeNull()
  writeFileSync(root+'/.iapeer/peer-profile.json',JSON.stringify(bind('other')))
  expect(avatar('demo',env)).toEqual(bytes)
  writeFileSync(root+'/.iapeer/peer-profile.json','{}')
  expect(avatar('demo',env)).toBeNull()
}))

test('only recorded and unexpired Codex windows, no duplicate or inferred bucket',()=>{
  const now=1800000000000
  const bucket={window_minutes:10080,used_percent:70,resets_at:now/1000+3600}
  const event=(primary:unknown,secondary:unknown=null)=>({timestamp:new Date(now).toISOString(),type:'event_msg',
    payload:{type:'token_count',rate_limits:{limit_id:'codex',primary,secondary}}})
  expect(windows([event(null,bucket)],now)).toEqual([{minutes:10080,remaining:30,resetAt:bucket.resets_at}])
  expect(windows([event(bucket,bucket)],now)).toEqual([])
  expect(windows([event(bucket)],now+3600000)).toEqual([])
  expect(windows([event(bucket),event({...bucket,used_percent:-1})],now)).toEqual([])
  expect(windows([event({...bucket,window_minutes:60})],now)).toEqual([])
})

test('marker and board, not a hot pane or the previous turn, determine the timer',()=>temp(root=>{
  const engine=new ActivityEngine({env:{IAPEER_ROOT:root}})
  const file=root+'/logs/iapeer/turns.log'
  mkdirSync(root+'/logs/iapeer',{recursive:true})
  const now=Date.now()-1000
  const marker=(ev:string,at:number)=>'ev='+ev+' personality=demo runtime=codex at='+at+'\n'
  const board=(status:string,activity?:string)=>engine.projectFleet({peers:[
    {personality:'demo',runtimes:[{runtime:'codex',status,activity}]}
  ]})
  writeFileSync(file,marker('turn-started',now-9*3600000)+marker('turn-ended',now-8000)+marker('turn-started',now))
  board('live','working')
  expect(engine.summarySnapshot()).toEqual([{peer:'demo',runtime:'codex',busy:true,since:new Date(now).toISOString()}])
  board('live','idle')
  expect(engine.summarySnapshot()).toEqual([])
  board('asleep')
  expect(engine.summarySnapshot()).toEqual([])
  board('live','unknown')
  expect(engine.summarySnapshot()).toEqual([])
  writeFileSync(file,marker('turn-ended',now))
  board('live','working')
  expect(engine.summarySnapshot()[0].since).toBeUndefined()
}))

test('session discovery handles long headers, changing ownership and bounded body',()=>temp(root=>{
  const dir=root+'/.codex/sessions',file=dir+'/rollout-demo.jsonl'
  mkdirSync(dir,{recursive:true})
  const write=(cwd:string)=>writeFileSync(file,JSON.stringify({type:'session_meta',payload:{pad:'x'.repeat(256*1024),cwd}})+'\n'+'x'.repeat(1024*1024))
  write('/demo')
  expect(codexTranscriptPath('/demo',{HOME:root})).toBe(file)
  write('/another')
  expect(codexTranscriptPath('/demo',{HOME:root})).toBeNull()
}))

test('a hot Codex pane does not reopen a terminal turn with no final answer',()=>temp(root=>{
  const env={HOME:root,IAPEER_ROOT:root},peer='demo'
  const dir=root+'/.codex/sessions',pane=root+'/logs/lifecycle',journal=dir+'/rollout-demo.jsonl'
  mkdirSync(dir,{recursive:true});mkdirSync(pane,{recursive:true})
  writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers:[{personality:peer,cwd:root,default_runtime:'codex'}]}))
  const head=JSON.stringify({type:'session_meta',payload:{cwd:root}})+'\n'
  const marker=(type:string)=>JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload:{type}})+'\n'
  let body=head+marker('task_started')
  writeFileSync(journal,body)
  writeFileSync(pane+'/codex-demo.log','hot')
  const e=new ActivityEngine({env})
  const events:string[]=[]
  try {
    e.subscribe(peer,x=>events.push(x.kind))
    const tick=()=> (e as any).tick((e as any).watchers.get(peer))
    tick()
    expect(e.summarySnapshot()[0]?.busy).toBeTrue()
    for(const end of ['task_complete','turn_aborted']){
      body+=marker(end);writeFileSync(journal,body)
      tick();tick()
      expect(e.summarySnapshot()).toEqual([])
      expect(events.at(-1)).toBe('turn-end')
      body+=marker('task_started');writeFileSync(journal,body)
      tick()
      expect(e.summarySnapshot()[0]?.busy).toBeTrue()
    }
  } finally {e.stop()}
}))
