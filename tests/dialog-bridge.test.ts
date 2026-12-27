import { test,expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,dirname } from 'node:path'
import { HistoryStore,historyFilePath } from '../src/history.ts'
import { DialogCli, type Result, type Submission } from '../src/dialogCli.ts'
import { DialogBridge } from '../src/dialogBridge.ts'
import { MessageHub,startConsoleServer } from '../src/server.ts'

const fixture=()=>{
  const root=mkdtempSync(join(tmpdir(),'dialog-'))
  const env={HOME:root,IAPEER_ROOT:root,IAPEER_TEST_SANDBOX:'1',PATH:'/bin:/usr/bin'}
  const index=join(root,'state/supervisor/dialog/codex-echo/bindings.json')
  mkdirSync(dirname(index),{recursive:true})
  const select=(epoch='first')=>writeFileSync(index,JSON.stringify({
    version:1,identity:'codex-echo',intervals:[{epoch}]}),{mode:0o600})
  select()
  return {env,root,select,cleanup:()=>rmSync(root,{recursive:true,force:true})}
}
const draft=(text:string):Submission=>({dir:'out',peer:'echo',chatId:crypto.randomUUID(),ts:new Date().toISOString(),text})
const now=Date.now()-10000
const speech=(itemId:string,at=now)=>({kind:'speech' as const,phase:'commentary' as const,turnId:'turn',threadId:'root',itemId,at,text:'да'})

test('binary-only probe, runtime fences, UTF-8 payload, no second path on ambiguous outcomes',async()=>{
  const {root,env,cleanup}=fixture()
  const bin=join(root,'fixture'),attempts=join(root,'attempts'),result=join(root,'outcome')
  const m=draft('\uFEFF \t\n  Привет <iap> \n\n')
  m.attachments=['/synthetic/1 2','/synthetic/3']
  const accepted={version:1,peer:m.peer,requestId:m.chatId,state:'delivered',runtime:'codex',at:123,
    threadId:'root',turnId:'turn',itemId:'item',clientUserMessageId:'user'}
  const legacy:string[]=[]
  try {
    writeFileSync(bin,[
      '#!/bin/sh','set -eu',
      'if [ "$*" = "submission --protocol --binary-only --dialog" ]; then cat probe;exit 0;fi',
      'test "$1" = dialog','echo "$2" >>attempts',
      'if [ "$2" = legacy ]; then test "$7" = "host:42 START"; cat legacy; exit 0; fi',
      'if [ "$2" = send ]; then test "$6" = --message-file; cp "$7" copy; printf "%s" "$7" >name; shift 7; printf "%s" "$*" >files; fi',
      'cat outcome; exit "$(cat code)"'
    ].join('\n'),{mode:0o700})
    const cli=new DialogCli(bin,root,env,async (s,rt)=>{
      expect(s).toBe(m);legacy.push(rt??'old');return {ok:true}
    })
    const pre=(x:object)=>writeFileSync(join(root,'probe'),JSON.stringify(x))
    const returns=(x:unknown,code=0)=>{
      writeFileSync(result,JSON.stringify(x));writeFileSync(join(root,'code'),String(code))
    }
    pre({version:2,ready:false})
    expect(await cli.send(m)).toEqual({ok:true,mode:'iap'})
    pre({version:2,ready:false,dialog:false})
    expect((await cli.send(m)).ok).toBe(false)
    expect(legacy).toEqual(['old'])
    pre({version:2,ready:false,dialog:1})
    returns(accepted)
    expect(await cli.send(m)).toEqual({ok:true,mode:'native',at:123})
    expect(readFileSync(join(root,'copy'),'utf8')).toBe(m.text)
    expect(readFileSync(join(root,'files'),'utf8')).toBe('--attachment /synthetic/1 2 --attachment /synthetic/3')
    expect(()=>statSync(readFileSync(join(root,'name'),'utf8'))).toThrow()
    const unsupported={...accepted,state:'unsupported',runtime:'claude',reason:'legacy-runtime'}
    for(const body of [{...accepted,peer:'other'},{...accepted,at:undefined},{...accepted,requestId:crypto.randomUUID()},
      {...accepted,state:'review'},unsupported,null]){
      returns(body)
      expect(await cli.send(m)).toEqual({ok:false})
    }
    returns({...accepted,state:'not-accepted',reason:'unknown-id'},2)
    expect(await cli.status(m.peer,m.chatId)).toEqual({ok:false})
    returns({...accepted,state:'not-accepted',reason:'subagent-view'},2)
    expect(await cli.send(m)).toMatchObject({ok:false,rejected:true,detail:'subagent-view'})
    returns(unsupported,4)
    expect(await cli.send(m)).toEqual({ok:true,mode:'iap',runtime:'claude'})
    expect(legacy).toEqual(['old','claude'])
    returns({...accepted,state:'unsupported',reason:'legacy-host',hostToken:'host:42 START'},4)
    writeFileSync(join(root,'legacy'),JSON.stringify({...accepted,reason:'legacy-host'}))
    expect(await cli.send(m)).toEqual({ok:true,mode:'iap',runtime:'codex'})
    const gaps=['lost-rollout-proof','invalid-record','oversize-record'].map(reason=>({reason}))
    returns({version:1,peer:m.peer,more:false,cursor:'end',gaps,events:[speech('first')]})
    expect((await cli.events('echo')).gaps).toEqual(gaps)
    returns({version:1,peer:m.peer,more:true,cursor:'end',events:[]})
    await expect(cli.events('echo','end')).rejects.toThrow()
    const log=readFileSync(attempts,'utf8')
    expect(log.match(/legacy/g)).toHaveLength(1)
    pre({version:2,ready:false})
    await expect(cli.events('echo')).rejects.toThrow()
    expect((await cli.status(m.peer,m.chatId)).ok).toBe(false)
    expect(readFileSync(attempts,'utf8')).toBe(log)
  }finally{cleanup()}
})

test('pending → authoritative status only; actor, peer, chronology, replay, crash recovery and explicit gaps',async()=>{
  const {root,env,select,cleanup}=fixture()
  const file=historyFilePath(env), m=draft('\tда\n')
  const input={...speech('in'),kind:'input' as const,requestId:m.chatId,text:'/private/NEVER-EXPOSE'}
  const logs:string[]=[],banners:number[]=[],cursors:(string|undefined)[]=[]
  let status:Result={ok:false}, calls=0,checks=0
  const cli={
    async send(){calls++;return {ok:false,pending:true}},
    async status(){checks++;await Bun.sleep(15);return status},
    async events(_peer:string,cur?:string){
      cursors.push(cur)
      if(!cur)return {cursor:'c1',more:true,events:[input],gaps:[{reason:'lost-rollout-proof'}]}
      return {cursor:'c2',more:false,events:[speech('a'),speech('b'),speech('a'),
        {...speech('a'),phase:'final_answer' as const},{...speech('a'),turnId:'new'},
        {...speech('a'),threadId:'other'},speech('live',Date.now()+1)]}
    }
  }
  const boot=()=>{
    const store=new HistoryStore(file);store.load()
    const hub=new MessageHub(500,store);hub.adopt(store.lastId,store.query({limit:500}))
    hub.subscribe((row,notify)=>{if(notify)banners.push(row.id)})
    const dialog=new DialogBridge({cli,hub,store,env,peers:()=>['echo'],delivered:()=>{},log:e=>logs.push(e)})
    return {dialog,store,hub}
  }
  let ctx=boot()
  try{
    expect(ctx.dialog.receipts.claim(m.chatId,m.peer)).toBe(true)
    expect(await ctx.dialog.submit(m)).toEqual({ok:false})
    expect(ctx.dialog.receipts.claim(m.chatId,m.peer)).toBe(false)
    await Promise.all([ctx.dialog.scan(),ctx.dialog.scan(),ctx.dialog.check(m.peer,m.chatId),ctx.dialog.check('other',m.chatId)])
    expect(checks).toBe(2)
    expect(ctx.dialog.receipts.lookup(m.chatId,m.peer)?.status).toBe('unknown')
    expect(ctx.store.query({limit:100})).toHaveLength(5)
    expect(cursors).toEqual([undefined,'c1'])
    expect(banners).toEqual([5])
    expect(logs).toContain('dialog.history-gap')
    await ctx.dialog.scan()
    expect(cursors).toHaveLength(2)
    ctx.dialog.stop()
    appendFileSync(file,'{"id":6,')
    status={ok:true,mode:'native',at:now}
    ctx=boot()
    await ctx.dialog.scan()
    expect(checks).toBe(3)
    expect(ctx.dialog.receipts.lookup(m.chatId,m.peer)).toEqual({status:'delivered',messageId:6})
    expect(ctx.store.get(6)).toMatchObject({mode:'native',text:m.text,ts:new Date(now).toISOString()})
    expect(cursors.at(-1)).toBe('c2')
    expect(calls).toBe(1)
    expect(banners).toEqual([5])
    ctx.dialog.stop()
    ctx=boot()
    expect(ctx.store.get(6)?.chatId).toBe(m.chatId)
    select('replacement')
    await ctx.dialog.scan()
    expect(cursors.slice(-2)).toEqual([undefined,'c1'])
    expect(banners).toEqual([5])
    expect(readFileSync(file,'utf8')).not.toContain('NEVER-EXPOSE')
    const db=new Database(join(dirname(file),'dialog.sqlite'),{readonly:true})
    expect(db.query('SELECT id FROM pending').all()).toHaveLength(0)
    db.close()
  }finally{ctx.dialog.stop();cleanup()}
})

test('literal endpoint rejects mixtures before dispatch; files-only and captions are never controls',async()=>{
  const {env,cleanup}=fixture()
  let effects=0
  const sends:string[]=[]
  const server=startConsoleServer({env,port:0,owner:'sample',hub:new MessageHub(),
    send:async(_,text)=>{sends.push(text);return {ok:true}},
    control:async()=>{effects++;return {status:200,body:'{}'}}})
  try{
    const url='http://127.0.0.1:'+server.port+'/api/send'
    const post=(extra={},fields={})=>fetch(url,{method:'POST',headers:{
      'Content-Type':'application/json','X-Chat-ID':crypto.randomUUID(),'X-Web-Literal':'1',...extra},
      body:JSON.stringify({peer:'echo',message:'  /stop\n\t',...fields})})
    for(const header of ['X-Alias-Revision','X-Require-Alias','X-No-Alias','X-Confirm-Control','X-Web-Literal']){
      expect((await post({[header]:'other'})).status).toBe(400)
    }
    for(const extra of [{topic:''},{message:'normal'},{confirm:'yes'},{alias:'stop'}])
      expect((await post({},extra)).status).toBe(400)
    expect(await (await post()).json()).toMatchObject({ok:true})
    for(const caption of ['','/stop','// a\n\tb\n']){
      const body=new FormData()
      body.append('peer','echo');body.append('message',caption)
      body.append('files',new File(['file'],'one.txt'))
      const r=await fetch(url,{method:'POST',body})
      expect(await r.json()).toMatchObject({ok:true,message:{text:caption}})
    }
    expect(sends).toEqual(['  /stop\n\t','','/stop','// a\n\tb\n'])
    expect(effects).toBe(0)
  }finally{server.stop(true);cleanup()}
})
