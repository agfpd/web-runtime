import { test, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ownerFiles } from '../src/ownerFiles.ts'
import { saveUpload } from '../src/uploads.ts'
import type { ConsoleMessage } from '../src/server.ts'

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
      unlinkSync(path)
    }
    const saved=await saveUpload(new File([payload],'example.txt'),env)
    active={...row,dir:'out',attachments:[saved.path]}
    expect(token(active)).toBeUndefined()
    active.attachmentHashes=[saved.sha256!]
    const out=token(active)!
    expect(await (await fetchFile(out)).text()).toBe(payload)
    writeFileSync(saved.path,'changed')
    expect((await fetchFile(out)).status).toBe(404)
    active=undefined
    expect((await fetchFile(out)).status).toBe(404)
  } finally {rmSync(root,{recursive:true,force:true})}
})
