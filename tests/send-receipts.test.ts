import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageHub, startConsoleServer } from '../src/server.ts'

test('durable send claims: races, restart, rejection, ambiguity and peer isolation', async () => {
  const root = mkdtempSync(join(tmpdir(),'web-claims-'))
  const env = {IAPEER_ROOT:root, HOME:root, IAPEER_TEST_SANDBOX:'1'}
  const calls: string[] = []
  const start = () => startConsoleServer({ port:0, owner:'owner', env, hub:new MessageHub(),
    send:async (_,msg) => {
      calls.push(msg)
      await Bun.sleep(10)
      return { ok:msg==='same', rejected:msg==='denied' }
    } })
  let server=start()
  const get=(path:string,opts?:RequestInit)=> fetch('http://127.0.0.1:'+server.port+path,opts)
  const post=(id:string,message='same',peer='blue')=>get('/api/send',{ method:'POST',
    headers:{'Content-Type':'application/json','X-Chat-ID':id},body:JSON.stringify({peer,message})})
  const status=async(id:string,peer='blue')=>(await get('/api/send-status?peer='+peer+'&id='+id)).json() as Promise<any>
  const id=crypto.randomUUID(), denied=crypto.randomUUID(), ambiguous=crypto.randomUUID()
  try {
    const events=await get('/api/stream')
    const reader=events.body!.getReader()
    const pair=await Promise.all([post(id),post(id)])
    expect(pair.map(r=>r.status).sort()).toEqual([200,409])
    expect(await pair.find(r=>r.status===200)!.json()).toMatchObject({ok:true,message:{peer:'blue',chatId:id,id:1}})
    let data=''
    while(!data.includes(id)) data+=new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    expect(await status(id)).toEqual({peer:'blue',chatId:id,messageId:1,status:'delivered'})
    expect(await status(id,'green')).toMatchObject({status:'unknown'})
    expect((await post(id,'other','green')).status).toBe(409)
    expect((await post('bad')).status).toBe(400)
    expect((await post(crypto.randomUUID())).status).toBe(200)
    expect(await (await get('/api/messages?peer=blue')).json()).toMatchObject({messages:[{chatId:id},{id:2}]})
    expect(await (await post(denied,'denied')).json()).toMatchObject({chatId:denied,status:'rejected'})
    expect(await (await post(ambiguous,'timeout')).json()).toMatchObject({chatId:ambiguous,status:'unknown'})
    server.stop(true)
    server=start()
    for(const token of [id,denied,ambiguous]) expect((await post(token)).status).toBe(409)
    expect((await status(id)).status).toBe('delivered')
    expect((await status(denied)).status).toBe('rejected')
    expect((await status(ambiguous)).status).toBe('unknown')
    expect(calls).toEqual(['same','same','denied','timeout'])
    server.stop(true)
    env.IAPEER_ROOT=join(root,'unwritable')
    writeFileSync(env.IAPEER_ROOT,'file')
    server=start()
    expect((await post(crypto.randomUUID())).status).toBe(503)
    expect(calls.length).toBe(4)
  } finally { server.stop(true);rmSync(root,{recursive:true,force:true}) }
})
