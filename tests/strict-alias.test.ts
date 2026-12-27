import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageHub, startConsoleServer } from '../src/server.ts'

test('strict alias binds current peer, name and template, no control or fallback on stale menu', async () => {
  const root=mkdtempSync(join(tmpdir(),'alias-test-'))
  const calls:string[]=[]
  const aliases:Record<string,string>={'/sample':'first','/other':'first','/new':'bad','/activity':'bad','/Start':'bad'}
  const server=startConsoleServer({owner:'demo',port:0,hub:new MessageHub(),
    env:{HOME:root,IAPEER_ROOT:root,IAPEER_TEST_SANDBOX:'1'},peerAliases:()=>({...aliases}),
    send:async(p,m)=>{calls.push(p+':'+m);return {ok:true}},
    control:async()=>{calls.push('control');return {status:200,body:'{}'}}})
  const base='http://127.0.0.1:'+server.port
  async function menu(){
    const body=await fetch(base+'/api/peer/blue/commands').then(r=>r.json()) as any
    return Object.fromEntries(body.aliases.map((a:any)=>[a.name,a.revision]))
  }
  async function post(key:string,revision:string,message=key,peer='blue',chatId=crypto.randomUUID()){
    const headers:Record<string,string>={'Content-Type':'application/json','X-Chat-ID':chatId}
    if(key) headers['X-Require-Alias']=key
    if(revision)headers['X-Alias-Revision']=revision
    return fetch(base+'/api/send',{method:'POST',headers,body:JSON.stringify({peer,message})})
  }
  try{
    expect(await (await fetch(base+'/api/meta')).json()).toMatchObject({accessProfile:'console-v1'})
    // A verbatim agent command must not silently expand if a profile gains an alias.
    const literal=await fetch(base+'/api/send',{method:'POST',
      headers:{'Content-Type':'application/json','X-Chat-ID':crypto.randomUUID(),'X-No-Alias':'1'},
      body:JSON.stringify({peer:'blue',message:'/sample'})})
    expect(await literal.json()).toMatchObject({status:'rejected'})
    const m=await menu()
    const id=crypto.randomUUID()
    expect(m['/sample']).toMatch(/^[a-f0-9]{64}$/)
    for(const key of ['/new','/activity','/Start']){
      expect(await (await post(key,m[key])).json()).toMatchObject({status:'rejected'})
    }
    for(const [key,rev,msg,peer] of [['/sample','','/sample','blue'],['',m['/sample'],'/new','blue'],
      ['/sample',m['/sample'],'/other','blue'],['/sample',m['/sample'],'/sample','green']]){
      expect(await (await post(key,rev,msg,peer)).json()).toMatchObject({status:'rejected'})
    }
    delete aliases['/sample']
    expect(await (await post('/sample',m['/sample'],'/sample','blue',id)).json()).toMatchObject({chatId:id,status:'rejected'})
    expect((await menu())['/sample']).toBeUndefined()
    aliases['/sample']='second'
    expect(await (await post('/sample',m['/sample'])).json()).toMatchObject({status:'rejected'})
    expect(calls).toEqual([])
    const updated=await menu()
    expect((await post('/sample',updated['/sample'],'/sample','blue',id)).status).toBe(409)
    expect(await (await post('/sample',updated['/sample'],'/sample args')).json()).toMatchObject({ok:true})
    await post('','','/unknown')
    await post('/sample',updated['/sample'],'/sample   x\n\ty  \n')
    expect(calls).toEqual(['blue:second\n\nargs','blue:/unknown','blue:second\n\n  x\n\ty  \n'])
  }finally{server.stop(true);rmSync(root,{recursive:true,force:true})}
})
