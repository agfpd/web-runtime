import {test,expect} from 'bun:test'
import {mkdtempSync,realpathSync,existsSync,lstatSync,chmodSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {MessageHub,startConsoleServer} from '../src/server.ts'
import {startGatePush} from '../src/gatePush.ts'
import {runInNewContext} from 'node:vm'

test('private live replies: explicit Unix socket, no TCP, no replay or service traffic', async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'gp-')))
  const socket=join(dir,'s')
  const hub=new MessageHub()
  const env={HOME:dir,IAPEER_ROOT:dir,IAPEER_TEST_SANDBOX:'1'}
  const service=startConsoleServer({port:0,owner:'demo',env,hub,send:async()=>{throw Error('no send')}})
  let stop: (()=>void)|undefined
  try{
    expect(await startGatePush(undefined,hub)).toBeUndefined()
    expect(existsSync(socket)).toBe(false)
    chmodSync(dir,0o755)
    await expect(startGatePush(socket,hub)).rejects.toThrow()
    chmodSync(dir,0o700)
    writeFileSync(socket,'occupied')
    await expect(startGatePush(socket,hub)).rejects.toThrow()
    rmSync(socket)
    const event={fromPersonality:'echo',fromRuntime:'codex',fromIntelligence:'artificial',message:'SECRET',attachments:[]} as const
    const answer=()=>hub.recordInbound({...event,attachments:[]})
    answer()
    stop=await startGatePush(socket,hub)
    expect(lstatSync(socket).mode&0o777).toBe(0o600)
    await expect(startGatePush(socket,hub)).rejects.toThrow()
    const url='/api/gate-push/events'
    const base='http://127.0.0.1:'+service.port
    for(const path of [url, '/api/gate-push/preview/1', '/gate-sw.js','/api/gate-push/key']){
      expect((await fetch(base+path)).status).toBe(404)
    }
    const read=(path=url,options:RequestInit={})=>fetch('http://localhost'+path,
      {unix:socket,signal:AbortSignal.timeout(2500),...options})
    expect((await read('/api/messages')).status).toBe(404)
    expect((await read(url+'?peer=echo')).status).toBe(404)
    expect((await read(url,{headers:{Origin:'https://example.invalid'}})).status).toBe(404)
    expect((await read(url,{method:'POST'})).status).toBe(404)
    const r=await read(url,{headers:{'Last-Event-ID':'1'}})
    expect(r.status).toBe(200)
    const rd=r.body!.getReader()
    const next=async()=>new TextDecoder().decode((await rd.read()).value)
    expect(await next()).toBe(': ready\n\n')
    const row={peer:'echo',runtime:'codex',intelligence:'artificial',dir:'in',text:'SECRET',ts:new Date().toISOString()} as const
    hub.record({...row,kind:'system'})
    hub.record({...row,peer:'iapeer-system'})
    hub.record({...row,runtime:'core'})
    hub.record({...row,dir:'out'})
    hub.record({...row,intelligence:'absent'})
    hub.record({...row,intelligence:undefined})
    hub.record({...row,text:''})
    const id=answer().id
    expect(await next()).toBe('event: message\ndata: {"id":'+id+',"peer":"echo"}\n\n')
    const file=hub.record({...row,text:'',attachments:['/secret/path']})
    expect(await next()).toBe('event: message\ndata: {"id":'+file.id+',"peer":"echo"}\n\n')
    const path='/api/gate-push/preview/'
    const result=await read(path+id)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(await result.json()).toEqual({id,peer:'echo',preview:'SECRET'})
    for(const n of [1,id-1,file.id])expect((await read(path+n)).status).toBe(404)
    for(const text of ['https://example.invalid', 'originalEnvelope', '<iap from="test">','/secret']){
      expect((await read(path+hub.record({...row,text}).id)).status).toBe(404)
    }
    const link='https://example.invalid/path?q=HIDDEN#anchor'
    for(const text of ['Готово '+link+' сегодня', 'Готово [сегодня]('+link+')',link+'\nГотово сегодня']){
      const r=await read(path+hub.record({...row,text}).id)
      expect((await r.json()).preview).toBe('Готово сегодня')
    }
    for(const [text,reason] of [[link,'empty'],['Готово '+link+' originalEnvelope','unsafe']]){
      const r=await read(path+hub.record({...row,text:text!}).id)
      expect(r.status).toBe(404)
      expect(r.headers.get('X-Preview-Reason')).toBe(reason)
    }
    expect((await read(path+file.id)).headers.get('X-Preview-Reason')).toBe('excluded')
    const sample=hub.record({...row,text:'A\r\n'+'🌍'.repeat(200)+'\nnever'})
    expect((await (await read(path+sample.id)).json()).preview).toBe('A\n'+'🌍'.repeat(157)+'…')
    await rd.cancel()
    stop?.()
    expect(existsSync(socket)).toBe(false)
    stop=await startGatePush(socket,hub)
  } finally {stop?.();service.stop(true);rmSync(dir,{recursive:true,force:true})}
})

test('Gate worker handles unreadable payload and opens only its own root', async()=>{
  const handlers:Record<string,(e:any)=>void>={}
  const calls:any[]=[]
  const self={location:{origin:'https://demo.invalid'},
    registration:{showNotification:async(...args:any[])=>{calls.push(args)}},
    clients:{openWindow:async(url:string)=>{calls.push(url)}},
    addEventListener:(name:string,handler:(e:any)=>void)=>{handlers[name]=handler}}
  runInNewContext(await Bun.file(join(import.meta.dir,'../src/gate-sw.js')).text(),{self,URL})
  expect(Object.keys(handlers).sort()).toEqual(['install','message','notificationclick','push'])
  const waits:Promise<any>[]=[]
  const waitUntil=(p:Promise<any>)=>waits.push(p)
  handlers.push({get data(){throw Error('payload read')},waitUntil})
  handlers.notificationclick({notification:{data:{url:'https://other.invalid/'},close(){}},waitUntil})
  await Promise.all(waits)
  expect(waits).toHaveLength(2)
  expect(calls).toEqual([['iapeer',{body:'New reply',tag:'reply'}],'https://demo.invalid/'])
})

test('addressed notifications: separate slots, checked consent, opaque warm and cold handoff', async()=>{
  const handlers:Record<string,(e:any)=>void>={}
  const notes:any[]=[], paths:string[]=[], reports:any[]=[], messages:any[]=[]
  const origin='https://demo.invalid'
  let warm=false, status=200
  const client={url:origin+'/',focus:async()=>client,postMessage:(data:any,ports:MessagePort[])=>{
    messages.push(data);ports[0]!.postMessage({ok:true})
  }}
  const self={location:{origin},registration:{showNotification:async(...args:any[])=>{notes.push(args)}},
    clients:{openWindow:async(url:string)=>paths.push(url),matchAll:async()=>warm?[client]:[]},
    addEventListener:(name:string,handler:(e:any)=>void)=>{handlers[name]=handler}}
  const fetch=async(path:string,opts:any)=>{
    if(path==='/api/gate-push/result'){reports.push(JSON.parse(opts.body));return {status:204}}
    if(path!=='/api/gate-push/check')throw Error()
    if(status===0)throw Error()
    return {status,json:async()=>({ok:status===200})}
  }
  runInNewContext(await Bun.file(join(import.meta.dir,'../src/gate-sw.js')).text(),
    {self,URL,fetch,MessageChannel,AbortController,setTimeout,clearTimeout})
  const dispatch=(type:string,event:any)=>new Promise((waitUntil,reject)=>{
    try{handlers[type]!({...event,waitUntil})}catch(error){reject(error)}
  })
  const push=(data:any)=>dispatch('push',{data:{json:()=>data}})
  const click=(i:number)=>dispatch('notificationclick',{notification:{data:notes[i][1].data,close(){}}})
  const a='a'.repeat(32),b='b'.repeat(32),legacy={v:2,grant:'c'.repeat(32),peer:'echo',preview:'Done'}
  const payload={...legacy,v:3,route:a}
  await push(payload)
  expect(notes[0]).toEqual(['echo',{body:'Done',data:{route:a},tag:'reply-'+a}])
  status=403
  await push({...payload,route:b,peer:'alpha'})
  expect(notes[1]).toEqual(['iapeer',{body:'New reply',data:{route:b},tag:'reply-'+b}])
  await click(1)
  expect(paths).toEqual([origin+'/#reply='+b])
  warm=true
  await click(0)
  expect(paths).toHaveLength(1)
  expect(messages).toEqual([{type:'gate-reply',route:a}])
  status=0
  await push(payload)
  await push({v:3,route:b})
  await push({...payload,more:1})
  expect(reports.map(x=>x.reason)).toEqual(['shown','denied','network','generic','invalid'])
  expect(reports.every(x=>Object.keys(x).sort().join()==='reason,route')).toBe(true)
  expect(notes.slice(2).every(x=>x[0]==='iapeer'&&x[1].body==='New reply')).toBe(true)
  status=200
  await push(legacy)
  expect(notes.at(-1)).toEqual(['echo',{body:'Done',tag:'reply'}])
})
