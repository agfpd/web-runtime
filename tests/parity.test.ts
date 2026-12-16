import { test, expect } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownerNotices } from '../src/notifierNotice.ts'
import { MessageHub, startConsoleServer } from '../src/server.ts'

test('owner projection preserves global incidents and rejects ambiguous scopes before projection', () => {
  const uid='12345678-1234-1234-1234-123456789012'
  const common={ audience:'owner', revision:1, summary:'PRIVATE',content:'PRIVATE' }
  const monitor={...common,id:'ms-'+uid,kind:'monitor-silent',recovered:false}
  const gap={...common,id:'gap-'+uid,kind:'delivery-audit-gap'}
  const delivery={...common,id:'nu-'+uid,kind:'notifier-undelivered',recovered:false,
    counts:{waiting:1,unknown:0,expired:0,accepted:0}}
  const peer={...common,id:'n1',personality:'echo',runtime:'codex',kind:'peer-mute',errorType:'rate_limit',count:2}
  const goal={...peer,id:'n2',kind:'peer-goal-stalled',errorType:'blocked'}
  const all=[monitor,gap,delivery,peer,goal]
  const index=new Map()
  const rows=ownerNotices(all,index)
  expect(rows.map(x=>x.kind)).toEqual(all.map(x=>x.kind))
  expect(JSON.stringify(rows)).not.toContain('PRIVATE')
  for(const patch of [{audience:undefined},{audience:'operator'},{peer:'hidden'},{kind:'unknown'}]){
    expect(ownerNotices(all.map(x=>({...x,...patch})),index)).toEqual([])
  }
  expect(ownerNotices([{...monitor,personality:'hidden'},{...peer,personality:undefined}],index)).toEqual([])
  ownerNotices([{...monitor,revision:2,recovered:true}],index)
  expect(ownerNotices([monitor],index)[0]?.recovered).toBe(true)
})

test('bound speech checks immutable content, role, peer and gesture before synthetic TTS',async()=>{
  const root=mkdtempSync(join(tmpdir(),'web-speech-'))
  const hub=new MessageHub()
  const calls:string[]=[]
  const server=startConsoleServer({port:0,owner:'sample',hub,env:{IAPEER_ROOT:root,IAPEER_TEST_SANDBOX:'1'},
    send:async()=>({ok:true}),tts:async text=>{
      calls.push(text)
      return {ok:true,body:new Blob(['OggS synthetic audio']).stream(),contentType:'audio/ogg'}
    }})
  try{
    const origin='http://127.0.0.1:'+server.port
    const row=hub.record({dir:'in',peer:'echo',runtime:'codex',intelligence:'artificial',ts:new Date().toISOString(),text:' sample '})
    const digest=createHash('sha256').update(row.text).digest('hex')
    const post=(patch:object={},headers:Record<string,string>={})=>fetch(origin+'/api/voice/tts-message',{
      method:'POST',headers:{origin,'Sec-Fetch-Site':'same-origin','X-Owner':'1','X-Iapeer-Peer':'echo',
        'X-Chat-ID':randomUUID(),'Content-Type':'application/json',...headers},body:JSON.stringify({id:row.id,peer:row.peer,digest,...patch})})
    expect((await post({digest:'0'.repeat(64)})).status).toBe(409)
    expect((await post({peer:'alpha'},{'X-Iapeer-Peer':'alpha'})).status).toBe(409)
    expect((await post({text:'other'})).status).toBe(400)
    expect((await post({},{'X-Chat-ID':'x'})).status).toBe(403)
    const outbound=hub.record({...row,dir:'out'})
    expect((await post({id:outbound.id})).status).toBe(409)
    expect(calls).toEqual([])
    const r=await post()
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toContain('no-store')
    expect(await r.text()).toStartWith('OggS')
    expect(calls).toEqual([row.text.trim()])
  }finally{server.stop();rmSync(root,{recursive:true,force:true})}
})
