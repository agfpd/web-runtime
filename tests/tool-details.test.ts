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
    expect(projected.map(s=>!!s.detailId)).toEqual([true,true,true,true,true,true,true,false,true,true,true])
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
    for(const [i,fields] of [[2,{input:'eval(load("send"))',output:'SYNTHETIC'}],[3,{inputUnavailable:'restricted'}],[4,{inputUnavailable:'restricted',outputUnavailable:'restricted'}],[5,{input:'test',outputUnavailable:'restricted'}]] as const){
      const result=await (await post({...query,detailId:projected[i].detailId})).json() as any
      expect(result).toMatchObject(fields)
      if(result.inputUnavailable)expect(result.input).toBeUndefined()
      if(result.outputUnavailable)expect(result.output).toBeUndefined()
    }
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

test('history and live allow message bodies, not wrappers, raw labels, private paths or receipts',()=>{
  const details=new ToolDetails({IAPEER_ROOT:'/nonexistent'})
  const meta={peer:'echo',turnId:'echo:1',ts:'now',seq:1,originalEnvelope:'PRIVATE'}
  const inbound={kind:'inbound-step',from:'alpha',fromRuntime:'codex',body:'hello\n[iapeer taskId=12345678-1234-1234-1234-123456789012]',attachments:['/PRIVATE']}
  const out={kind:'tool',outbound:true,tool:'IAP',label:'alpha · codex',outcome:'accepted',input:'reply',output:'PRIVATE'}
  const restricted={kind:'tool',tool:'js',input:'Bearer mock-test-1234',outcome:'PRIVATE',label:'PRIVATE'}
  const live=[inbound,out,restricted].map(e=>details.event({...meta,...e} as any))
  const history=details.history({...meta,inbound,steps:[out,restricted]} as any)
  for(const row of [live,history]){
    const body=JSON.stringify(row)
    expect(body).not.toMatch(/PRIVATE|taskId|mock-test/)
    expect(body).toContain('hello')
    expect(body).toContain('reply')
    expect(body).toContain('accepted')
  }
})

test('exact live card survives 400-event eviction and handoff; similar calls cannot substitute',async()=>{
  const {ActivityEngine}=await import('../src/activity.ts')
  const root=mkdtempSync(join(tmpdir(),'live-identity-'))
  const env={IAPEER_ROOT:root,HOME:root}
  const activity=new ActivityEngine({env})
  try{
    const mode=new ToolDetails(env)
    const turns=new TurnStore(join(root,'turns.jsonl'))
    const opts:ConsoleServerOptions={env,turns,activity,hub:new MessageHub(),port:0,owner:'sample',send:async()=>({ok:true})}
    const watcher={turnActive:true,turnStartedAt:10,peer:'echo',runtime:'codex',turnRing:[],turnSteps:[],turnByCall:new Map(),subscribers:new Set(),steps:0,seq:0}
    // Drive actual ingest/emit without timers, sockets or a host transcript.
    const engine=activity as any
    engine.watchers.set('echo',watcher)
    const ingest=(event:object)=>engine.ingest(watcher,event)
    const headers={'content-type':'application/json','x-owner':'1','sec-fetch-site':'same-origin',origin:'http://localhost',host:'localhost','x-iapeer-peer':'echo'}
    const post=(value:unknown,change=false)=>{
      const body=JSON.stringify(value)
      return mode.handle(new Request('http://localhost/',{method:'POST',headers:{...headers,'content-length':String(body.length)},body}),opts,change)
    }
    const initial=await (await mode.handle(new Request('http://localhost/'),opts,true)).json() as any
    const on=await (await post({...initial,enabled:true},true)).json() as any
    const call={kind:'tool',tool:'exec',input:'text(42)',at:10}
    ingest({...call,callId:'first'})
    const id=(mode.event(activity.detailEvents('echo')[0]!) as any).detailId
    const query={peer:'echo',turnId:'echo:10',revision:on.revision,detailId:id}
    const verify=async()=>{
      const r=await post(query)
      expect(r.status).toBe(200)
      expect(await r.json()).toMatchObject({input:'text(42)',output:'FIRST',detailId:id})
    }
    ingest({kind:'tool-result',callId:'first',output:'FIRST'})
    await verify()
    for(let i=0;i<211;i++){
      ingest({...call,callId:'other'+i})
      ingest({kind:'tool-result',callId:'other'+i,output:'OTHER'})
    }
    expect(activity.detailEvents('echo')).toHaveLength(400)
    await verify()
    const record={id:'echo:10',peer:'echo',runtime:'codex',startedAt:10,endedAt:20,durationMs:10,afterId:0,tokens:null,steps:watcher.turnSteps}
    turns.append(record)
    watcher.turnStartedAt=30;watcher.turnRing=[];watcher.turnSteps=[];watcher.turnByCall=new Map()
    ingest({...call,callId:'first'})
    await verify()
    expect((await post({...query,turnId:'echo:30'})).status).toBe(404)
    expect(JSON.stringify(mode.history(record))).not.toContain('FIRST')
    const key=(mode.event(activity.detailEvents('echo')[0]!) as any).detailId
    ingest({...call,callId:'first'})
    ingest({kind:'tool-result',callId:'first',output:'WRONG'})
    const conflict=await post({...query,turnId:'echo:30',detailId:key})
    expect(await conflict.json()).toMatchObject({unavailable:'ambiguous'})
    await post({...on,enabled:false},true)
    expect((await post(query)).status).toBe(409)
  }finally{activity.stop();rmSync(root,{recursive:true,force:true})}
})
