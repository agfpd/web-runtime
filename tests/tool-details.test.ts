import {expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ToolDetails} from '../src/toolDetails.ts'
import {codexRichEvents} from '../src/activity.ts'
import {MessageHub,type ConsoleServerOptions} from '../src/server.ts'
import {TurnStore,type StoredTurn} from '../src/history.ts'

test('disclose scoped tool records only after explicit mode change, never on ordinary stream',async()=>{
  const root=mkdtempSync(join(tmpdir(),'test-web-detail-'))
  try{
    const env={IAPEER_ROOT:root}
    const mode=new ToolDetails(env)
    const turns=new TurnStore(join(root,'turns.jsonl'))
    const opts:ConsoleServerOptions={env,turns,hub:new MessageHub(),port:0,owner:'sample',send:async()=>({ok:true})}
    const records:StoredTurn={id:'echo:10',peer:'echo',runtime:'codex',startedAt:10,endedAt:20,durationMs:10,afterId:0,tokens:null,steps:[
      {tool:'exec',input:'text(await tools.exec_command({cmd:"pwd"}))',output:'SYNTHETIC'},
      {tool:'exec',input:'text(1+2)',output:'3'},
      {tool:'exec',input:'eval(load("send"))',output:'SYNTHETIC'},
      {tool:'exec',input:'text(await tools.exec_command({cmd:"pwd"}));send_to_peer()',output:'SYNTHETIC'},
      {tool:'Bash',input:'cat AGENTS.md',output:'SYNTHETIC'},
      {tool:'Read',input:'test',output:'<system>synthetic</system>'},
      {tool:'Shell',input:'pwd',output:'Exit 2',isError:true},
      {tool:'send_to_peer',input:'SYNTHETIC'},
      {tool:'Computer Use',input:'{"code":"synthetic"}',output:'SYNTHETIC'},
      {tool:'exec_command',input:'pwd',output:'SYNTHETIC',outputTruncated:true},
      {tool:'calendar.lookup',input:'day',output:'SYNTHETIC',isError:true}
    ]}
    turns.append(records)
    const projected=mode.history(records).steps as {detailId?:string}[]
    expect(JSON.stringify(projected)).not.toContain('SYNTHETIC')
    expect(projected.map(s=>!!s.detailId)).toEqual([true,true,false,false,false,false,true,false,true,true,true])
    const raw=codexRichEvents({type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:'k',input:'text(await tools.exec_command({cmd:"pwd"}))'}})[0]!
    expect(raw.kind).toBe('tool')
    const event=mode.event({...raw,seq:1,ts:'x',turnId:'echo:10',peer:'echo'} as any)
    expect(event).toHaveProperty('detailId')
    expect(event).not.toHaveProperty('input')
    const headers={'content-type':'application/json','x-owner':'1','sec-fetch-site':'same-origin',origin:'http://localhost',host:'localhost','x-iapeer-peer':'echo'}
    const post=(value:unknown,change=false)=>{
      const body=JSON.stringify(value)
      return mode.handle(new Request('http://localhost/',{method:'POST',headers:{...headers,'content-length':String(body.length)},body}),opts,change)
    }
    const initial=await (await mode.handle(new Request('http://localhost/'),opts,true)).json() as any
    const query={peer:'echo',turnId:'echo:10',revision:initial.revision,detailId:projected[0].detailId}
    expect((await post(query)).status).toBe(403)
    const on=await (await post({...initial,enabled:true},true)).json() as any
    expect(on.enabled).toBe(true)
    query.revision=on.revision
    const body=await post(query)
    expect(body.headers.get('cache-control')).toContain('no-store')
    expect(await body.json()).toMatchObject({output:'SYNTHETIC'})
    const custom=await post({...query,detailId:projected.at(-1)!.detailId})
    expect(await custom.json()).toMatchObject({tool:'calendar.lookup',input:'day',output:'SYNTHETIC',isError:true})
    const changed=mode.history({...records,steps:[{...records.steps[0],output:'changed'} as any]}).steps[0] as any
    expect(changed.detailId).not.toBe(query.detailId)
    expect((await post({...query,turnId:'echo:101'})).status).toBe(404)
    expect((await post({...query,peer:'alpha'})).status).toBe(403)
    const fresh=await (await new ToolDetails(env).handle(new Request('http://localhost/'),opts,true)).json() as any
    expect(fresh.enabled).toBe(true)
    expect(fresh.revision).not.toBe(on.revision)
    expect((await post({...on,enabled:false},true)).status).toBe(200)
    expect((await post(query)).status).toBe(409)
  }finally{rmSync(root,{recursive:true,force:true})}
})
