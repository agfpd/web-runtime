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
