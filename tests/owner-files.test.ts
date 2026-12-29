import { test, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ownerFiles } from '../src/ownerFiles.ts'
import { saveUpload } from '../src/uploads.ts'
import { MessageHub, startConsoleServer, type ConsoleMessage } from '../src/server.ts'

test('IAP grants bind the delivery, recipient inbox and slot, never a Web message number', async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'iap-files-')))
  try{
    const bytes='example',hash=createHash('sha256').update(bytes).digest('hex')
    const dir=join(root,'state/iapeer/attachments/echo',hash)
    mkdirSync(dir,{recursive:true})
    const path=join(dir,'image.jpeg')
    writeFileSync(path,bytes)
    const proof={id:-7,peer:'echo',delivery:'first',attachments:[path,path]}
    let active:typeof proof|undefined=proof
    const mgr=ownerFiles('sample',{IAPEER_ROOT:root} as NodeJS.ProcessEnv,()=>undefined,undefined,()=>active)
    expect(mgr.deliveryFiles({...proof,peer:'other'})).toBeUndefined()
    expect(mgr.deliveryFiles({...proof,id:7})).toBeUndefined()
    const grant=mgr.deliveryFiles(proof)!
    expect(JSON.stringify(grant)).not.toContain(root)
    expect(grant.fileRef).toBe(-7)
    const [a,b]=grant.files
    expect(a!.token).not.toEqual(b!.token)
    const get=(ref='i7',peer='echo',index=0)=>{
      const url=new URL('http://localhost/api/owner-file/'+peer+'/'+ref+'/'+index+'/'+a!.token)
      return mgr.download(new Request(url,{headers:{'X-Iapeer-Peer':peer}}),url)
    }
    expect(await (await get()).text()).toBe(bytes)
    for(const id of ['7','-7','i07','i8'])expect((await get(id)).status).toBe(404)
    expect((await get('i7','other')).status).toBe(404)
    expect((await get('i7','echo',1)).status).toBe(404)
    const started=get()
    active={...proof,delivery:'replacement'}
    expect((await started).status).toBe(404)
    expect((await get()).status).toBe(404)
    active=proof
    writeFileSync(path,'changed')
    expect((await get()).status).toBe(404)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('only the verified journal bytes: no path, link, mutated inbox, stale handle or cross-chat fallback', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'web-bound-')))
  const env={IAPEER_ROOT:root} as NodeJS.ProcessEnv
  try {
    const payload='<b>data</b>', digest=createHash('sha256').update(payload).digest('hex')
    const dir=join(root,'state/iapeer/attachments/sample',digest)
    mkdirSync(dir,{recursive:true})
    const path=join(dir,'sample.html')
    writeFileSync(path,payload)
    const row:ConsoleMessage={id:1,peer:'echo',dir:'in',text:'',ts:new Date().toISOString(),attachments:[path]}
    let active:ConsoleMessage|undefined=row
    const init=()=>ownerFiles('sample',env,()=>active)
    const mgr=init()
    const token=(m:ConsoleMessage)=>{
      const out=mgr.project(m)
      return 'files' in out ? out.files[0]?.token : undefined
    }
    const fetchFile=(value:string,peer='echo',id=1,index=0,server=mgr)=>{
      const url=new URL('http://localhost/api/owner-file/'+peer+'/'+id+'/'+index+'/'+value)
      return server.download(new Request(url,{headers:{'X-Iapeer-Peer':peer}}),url)
    }
    const legacy={...row,files:[{token:'stale'}],attachments:[]}
    expect(mgr.project(legacy)).not.toHaveProperty('files')
    const valid=token(row)!
    expect(valid).toMatch(/^[a-f0-9]{64}$/)
    const size=(value:string)=>fetchFile(value+'?size=1')
    const first=size(valid),second=size(valid)
    expect((await size(valid)).status).toBe(429)
    for(const result of await Promise.all([first,second]))expect(result.status).toBe(200)
    const pending=size(valid)
    active=undefined
    expect((await pending).status).toBe(404)
    active=row
    const r=await fetchFile(valid)
    expect(r.headers.get('Content-Type')).toBe('application/octet-stream')
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(r.headers.get('Cache-Control')).toContain('no-store')
    expect(await r.text()).toBe(payload)
    for(const patch of [{attachments:[path.replace('sample/','another/')]},{attachments:[path+'/../sample.html']},
      {kind:'system' as const},{runtime:'core'},{topic:'delivery-acceptance'},{attachments:[join(root,'misc')]}]){
      expect(token({...row,...patch})).toBeUndefined()
    }
    expect((await fetchFile(valid,'alpha')).status).toBe(404)
    expect((await fetchFile(valid,'echo',1,1)).status).toBe(404)
    expect((await fetchFile(valid,'echo',2)).status).toBe(404)
    expect((await fetchFile(valid,'echo',1,0,init())).status).toBe(404)
    active={...row,ts:'new'}
    expect((await fetchFile(valid)).status).toBe(404)
    active=row
    const original=join(root,'another')
    renameSync(path,original)
    for(const link of [linkSync,symlinkSync]){
      link(original,path)
      expect((await fetchFile(valid)).status).toBe(404)
      expect((await size(valid)).status).toBe(404)
      unlinkSync(path)
    }
    const saved=await saveUpload(new File([payload],'example.txt'),env)
    active={...row,dir:'out',attachments:[saved.path]}
    expect(token(active)).toBeUndefined()
    active.attachmentHashes=[saved.sha256!]
    const out=token(active)!
    expect((await size(out)).headers.get('X-File-Size')).toBe(String(saved.bytes))
    expect(await (await fetchFile(out)).text()).toBe(payload)
    writeFileSync(saved.path,'changed')
    expect((await size(out)).headers.get('X-File-Size')).toBe('7')
    expect((await fetchFile(out)).status).toBe(404)
    active=undefined
    expect((await fetchFile(out)).status).toBe(404)
  } finally {rmSync(root,{recursive:true,force:true})}
})

test('owner-file size is a separate, grant-bound display hint for existing messages',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'web-size-')))
  const env={HOME:root,IAPEER_ROOT:root,IAPEER_TEST_SANDBOX:'1'}
  const hub=new MessageHub()
  const server=startConsoleServer({port:0,env,owner:'sample',hub,send:async()=>{throw Error('no send')}})
  try{
    const payload='Отчёт',hash=createHash('sha256').update(payload).digest('hex')
    const dir=join(root,'state/iapeer/attachments/sample',hash)
    mkdirSync(dir,{recursive:true})
    const path=join(dir,'report.txt')
    writeFileSync(path,payload)
    const row=hub.record({peer:'echo',dir:'in',text:'',ts:new Date().toISOString(),attachments:[path]})
    const base='http://127.0.0.1:'+server.port
    const {messages}=await (await fetch(base+'/api/messages?peer=echo')).json() as {messages:{files:{token:string}[]}[]}
    const [f]=messages[0].files
    expect(Object.keys(f).sort()).toEqual(['index','name','token'])
    const url=base+'/api/owner-file/echo/'+row.id+'/0/'+f.token
    const headers={'X-Iapeer-Peer':'echo'}
    const size=()=>fetch(url+'?size=1',{headers})
    const hint=await size()
    expect(hint.status).toBe(200)
    expect(hint.headers.get('Content-Length')).toBe('0')
    expect(hint.headers.get('X-File-Size')).toBe(String(Buffer.byteLength(payload)))
    expect(hint.headers.get('Cache-Control')).toContain('no-store')
    expect(hint.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(hint.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox")
    expect(await hint.text()).toBe('')
    for(const q of ['?size=0','?size=01','?size=%31','?size=1&size=1','?size=1&thumb=1','?preview=1&size=1','?page=1&size=1'])
      expect((await fetch(url+q,{headers})).status).toBe(404)
    for(const init of [{headers:{'X-Iapeer-Peer':'other'}},{headers:{...headers,Range:'bytes=0-1'}},{method:'HEAD',headers},{method:'POST',headers}])
      expect((await fetch(url+'?size=1',init)).status).toBe(404)
    expect((await fetch(url.replace('/0/','/1/')+'?size=1',{headers})).status).toBe(404)
    const original=await fetch(url,{headers})
    expect(original.headers.has('X-File-Size')).toBe(false)
    expect(await original.text()).toBe(payload)
    for(const n of [0,1,52428800,52428801]){
      truncateSync(path,n)
      const result=await size()
      const valid=n>0&&n<=52428800
      expect(result.status).toBe(valid?200:404)
      expect(result.headers.get('X-File-Size')).toBe(valid?String(n):null)
    }
  }finally{server.stop(true);rmSync(root,{recursive:true,force:true})}
})
