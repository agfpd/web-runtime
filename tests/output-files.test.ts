import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { OutputFiles } from '../src/outputFiles.ts'
import { ownerFiles } from '../src/ownerFiles.ts'
import type { ConsoleMessage } from '../src/server.ts'

function lab(){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'web-output-')))
  const cwd=join(root,'work'),dir=join(cwd,'output'),other=join(root,'other')
  const env={IAPEER_ROOT:root} as NodeJS.ProcessEnv
  const db=new Database(':memory:')
  db.exec('CREATE TABLE projection(k TEXT PRIMARY KEY, msg INTEGER NOT NULL)')
  const outputs=new OutputFiles(db,env)
  const peers=[{personality:'echo',cwd:cwd+'/'},{personality:'other',cwd:other}]
  const registry=(rows=peers)=>writeFileSync(join(root,'peers-profiles.json'),JSON.stringify({peers:rows}))
  registry()
  const put=(name:string,data='sample')=>{
    const path=join(dir,name)
    mkdirSync(dirname(path),{recursive:true,mode:0o700})
    writeFileSync(path,data,{mode:0o600})
    return path
  }
  let id=0
  const key=(i:number)=>createHash('sha256').update('event'+i).digest('hex')
  function row(paths:string[],patch:Partial<ConsoleMessage>={}):ConsoleMessage{
    const text=['Ready',...paths.map(path=>':codex-file-citation{path="'+path+'" purpose="output"}')].join('\n\n')
    return {id:++id,peer:'echo',dir:'in',text,runtime:'codex',intelligence:'artificial',ts:new Date(Date.now()+100).toISOString(),...patch}
  }
  function capture(m:ConsoleMessage,at=cwd,k=key(m.id)){
    db.run('INSERT OR REPLACE INTO projection VALUES(?,?)',[k,m.id])
    outputs.capture(k,m,at)
    return outputs.view(m)
  }
  return {env,cwd,dir,other,db,key,registry,peers,put,row,capture,outputs,cleanup(){db.close();rmSync(root,{recursive:true,force:true})}}
}

test('only immutable grants for the exact reply; never a path or a journal-supplied grant',async()=>{
  const s=lab()
  try{
    const file=s.put('pdf/Сводка 1.pdf','%PDF-1.7 original'),gone=join(s.dir,'gone.md')
    const m=s.row([file,gone,file])
    let active:ConsoleMessage=m
    const mgr=ownerFiles('demo',s.env,()=>active,{outputs:s.outputs,pendingOutput:()=>false})
    const project=(x:ConsoleMessage)=>JSON.parse(JSON.stringify(mgr.project(x)))
    const forged={...m,files:[{index:0,token:'stale'}],unavailableFiles:['spoof'],outputPending:true}
    expect(project(forged)).toEqual(m)
    s.outputs.capture(s.key(m.id),m,s.cwd)
    expect(project(m)).toEqual(m) // no native projection
    const view=s.capture(m)!
    expect(statSync(view.files[0].path).mode&0o777).toBe(0o600)
    const item=project(m)
    expect(item.text).toBe('Ready')
    expect(item.attachments).toBeUndefined()
    expect(item.unavailableFiles).toEqual(['gone.md'])
    expect(item.files).toHaveLength(1)
    expect(item.files[0].name).toBe('Сводка 1.pdf')
    expect(JSON.stringify(item)).not.toContain(s.cwd)
    expect(Object.keys(item.files[0]).sort()).toEqual(['index','name','token'])
    const token=item.files[0].token
    const get=(suffix='',index=0)=>{
      const url=new URL('http://localhost/api/owner-file/echo/'+m.id+'/'+index+'/'+token+suffix)
      return mgr.download(new Request(url,{headers:{'x-iapeer-peer':'echo'}}),url)
    }
    s.put('pdf/Сводка 1.pdf','%PDF-2 changed')
    s.put('gone.md','a new file')
    s.capture(m)
    expect(project(m)).toEqual(item)
    expect(await (await get()).text()).toBe('%PDF-1.7 original')
    expect((await get('?size=1')).headers.get('x-file-size')).toBe('17')
    expect((await get('',1)).status).toBe(404)
    for(const patch of [{text:'another\n\n'+m.text},{peer:'other'},{dir:'out' as const},{runtime:'core'},{kind:'system' as const},{id:2}]){
      active={...m,...patch}
      expect(project(active).files).toBeUndefined()
      expect((await get()).status).toBe(404)
    }
    active=m
    writeFileSync(view.files[0].path,'%PDF-1.7 tampered')
    expect((await get()).status).toBe(404)
    s.db.run('DELETE FROM projection')
    expect(project(m).files).toBeUndefined()
  }finally{s.cleanup()}
})

test('bounded author output only; old, shared, linked, private or mismatched sources never become grants',()=>{
  const s=lab()
  try{
    const good=s.put('good.txt'),outside=s.put('../../other/output/foreign.txt')
    const alias=join(s.dir,'alias.txt'),link=join(s.dir,'external')
    symlinkSync(outside,alias);symlinkSync(dirname(outside),link)
    const hard=join(s.dir,'hard.txt')
    linkSync(outside,hard)
    const big=s.put('huge.txt'),shared=s.put('shared.txt')
    truncateSync(big,50*1024*1024+1)
    chmodSync(shared,0o666)
    const blocked=[alias,join(link,'foreign.txt'),hard,outside,big,shared,s.put('empty.txt',''),
      s.put('.hidden/a.txt'),s.put('private/key.txt'),s.put('auth.csv'),s.put('vault.txt','-----BEGIN OPENSSH PRIVATE KEY-----'),
      s.put('data.txt','token=not-a-file'),s.put('key.pem'),s.put('run.sh'),s.put('wrong.pdf'),s.put('report.xlsx'),s.put('notes.txt','\0')]
    const v=s.capture(s.row(blocked))!
    expect(v.files).toHaveLength(0)
    expect(v.unavailable).toHaveLength(blocked.length)
    expect(v.unavailable.some(n=>n.includes('/'))).toBe(false)
    expect(s.capture(s.row([good],{ts:new Date(1).toISOString()}))?.files).toHaveLength(0)
    expect(s.capture(s.row([good]),s.other)?.files).toHaveLength(0)
    expect(s.capture(s.row([good]),s.cwd+'/')?.files).toHaveLength(1)
    for(const cwd of [s.cwd,s.dir,join(s.dir,'pdf')]){
      s.registry([...s.peers,{personality:'shared',cwd}])
      expect(s.capture(s.row([good]))?.files).toHaveLength(0)
    }
    s.registry([{personality:'echo',cwd:s.other}])
    expect(s.capture(s.row([good]))?.files).toHaveLength(0)
  }finally{s.cleanup()}
})

test('deduplicate only inside a reply; a failed append retries the exact reservation, not the source',()=>{
  const s=lab()
  try{
    const file=s.put('result.docx','PK\x03\x04 document')
    const first=s.row([file,file],{attachments:['/previous/result.docx']})
    expect(s.capture(first)).toEqual({text:'Ready',files:[],unavailable:[]})
    const m=s.row([file,file])
    const v=s.capture(m)!
    expect(v.files).toHaveLength(1)
    rmSync(file)
    const retry={...m,id:m.id+1}
    expect(s.capture(retry,s.cwd,s.key(m.id))).toEqual(v)
    expect(s.outputs.view(m)).toBeUndefined()
  }finally{s.cleanup()}
})
