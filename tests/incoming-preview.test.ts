import {expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync,rmSync,symlinkSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {ownerFiles} from '../src/ownerFiles.ts'
import {saveUpload} from '../src/uploads.ts'
import type {ConsoleMessage} from '../src/server.ts'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQIHWNgYAAAAAMAAU9ICq8AAAAASUVORK5CYII=','base64')
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')

test('incoming preview is a narrower use of an existing per-index download grant',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'preview-')))
  const env={IAPEER_ROOT:root}
  try{
    const put=(name:string,bytes:Buffer)=>{
      const dir=join(root,'state/iapeer/attachments/sample',hash(bytes))
      mkdirSync(dir,{recursive:true})
      const file=join(dir,name)
      writeFileSync(file,bytes)
      return file
    }
    const path=put('file.bin',png)
    const fake=put('fake.png',Buffer.from('<svg onload="alert(1)"/>'))
    const broken=put('broken.png',png.subarray(0,12))
    const msg:ConsoleMessage={id:12,peer:'echo',ts:new Date().toISOString(),text:'',dir:'in',attachments:[path,fake,path,broken]}
    const saved=await saveUpload(new File([new Uint8Array(png)],'sent.png'),env)
    const out:ConsoleMessage={...msg,id:13,dir:'out',attachments:[saved.path],attachmentHashes:[saved.sha256!]}
    const manager=ownerFiles('sample',env,id=>id===12?msg:out)
    const tokens=(m:ConsoleMessage)=>{
      const record=manager.project(m)
      if(!('files' in record))throw Error('missing handles')
      return record.files.map(f=>f.token)
    }
    const tokensIn=tokens(msg)
    const get=(i=0,token=tokensIn[i],query='?preview=1',peer='echo',id=12)=>{
      const url=new URL('http://localhost/api/owner-file/'+peer+'/'+id+'/'+i+'/'+token+query)
      return manager.download(new Request(url,{headers:{'X-Iapeer-Peer':peer}}),url)
    }
    expect(tokensIn[0]).not.toEqual(tokensIn[2])
    for(const r of [await get(2,tokensIn[0]),await get(0,undefined,'?preview=1','other'),
      await get(0,undefined,'?preview=1&preview=1'),await get(1),await get(3),
      await get(0,tokensIn[0],'?preview=1','echo',13)])expect(r.status).toBe(404)
    const sent=await get(0,tokens(out)[0],'?preview=1','echo',13)
    expect(sent.status).toBe(process.platform==='darwin'?200:404)
    if(sent.ok)expect(sent.headers.get('X-Photo-Preview')).toBe('png')
    const pending=get(0)
    expect((await get(2)).status).toBe(429)
    expect(await (await get(1,undefined,'')).text()).toContain('<svg')
    const res=await pending
    if(process.platform==='darwin'){
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Photo-Preview')).toBe('png')
      expect(res.headers.get('Content-Type')).toBe('application/octet-stream')
      expect(res.headers.get('Cache-Control')).toContain('no-store')
      const data=Buffer.from(await res.arrayBuffer())
      expect(data.subarray(0,8)).toEqual(png.subarray(0,8))
      expect(data.includes('eXIf')).toBe(false)
    }else expect(res.status).toBe(404)
    expect(Buffer.from(await (await get(0,undefined,'')).arrayBuffer())).toEqual(png)
    writeFileSync(path,Buffer.concat([png,Buffer.from('changed')]))
    expect((await get()).status).toBe(404)
    renameSync(path,path+'.orig')
    symlinkSync(path+'.orig',path)
    expect((await get()).status).toBe(404)
  }finally{rmSync(root,{recursive:true,force:true})}
})
