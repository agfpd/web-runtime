import {expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync,rmSync,symlinkSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {deflateSync} from 'node:zlib'
import {ownerFiles} from '../src/ownerFiles.ts'
import {saveUpload} from '../src/uploads.ts'
import {MessageHub,startConsoleServer,type ConsoleMessage} from '../src/server.ts'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQIHWNgYAAAAAMAAU9ICq8AAAAASUVORK5CYII=','base64')
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')

test('direct mediaThumb serves a bounded PNG on the same grant, not the full preview or original',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'web-thumb-')))
  const env={HOME:root,IAPEER_ROOT:root,IAPEER_TEST_SANDBOX:'1'}
  const hub=new MessageHub()
  const server=startConsoleServer({port:0,env,owner:'sample',hub,send:async()=>{throw Error('no send')}})
  try{
    const base='http://127.0.0.1:'+server.port
    expect(await (await fetch(base+'/api/meta')).json()).toMatchObject({mediaThumb:1})
    // A synthetic 1280×720 grayscale PNG, independent of optional encoders.
    const u32=(n:number)=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b}
    const chunk=(type:string,data:Buffer)=>{
      const body=Buffer.concat([Buffer.from(type),data])
      return Buffer.concat([u32(data.length),body,u32(Bun.hash.crc32(body))])
    }
    const bytes=Buffer.concat([png.subarray(0,8),
      chunk('IHDR',Buffer.concat([u32(1280),u32(720),Buffer.from([8,0,0,0,0])])),
      chunk('IDAT',deflateSync(Buffer.alloc(1281*720))),chunk('IEND',Buffer.alloc(0))])
    const saved=await saveUpload(new File([new Uint8Array(bytes)],'example.png'),env)
    const m=hub.record({peer:'echo',ts:new Date().toISOString(),dir:'out',text:'',
      attachments:[saved.path],attachmentHashes:[saved.sha256!]})
    const {messages}=await (await fetch(base+'/api/messages?peer=echo')).json() as {messages:{files:{token:string}[]}[]}
    const url=base+'/api/owner-file/echo/'+m.id+'/0/'+messages[0].files[0].token
    const headers={'X-Iapeer-Peer':'echo'}
    for(const q of ['?thumb=0','?thumb=01','?thumb=1&thumb=1','?thumb=1&preview=1','?preview=1&thumb=1','?thumb=%31']){
      expect((await fetch(url+q,{headers})).status).toBe(404)
    }
    for(const extra of [{'X-Iapeer-Peer':'other'},{...headers,Range:'bytes=0-1'}])
      expect((await fetch(url+'?thumb=1',{headers:extra})).status).toBe(404)
    for(const [q,size] of [['?thumb=1',[640,360]],['?preview=1',[1280,720]]] as const){
      const r=await fetch(url+q,{headers})
      if(process.platform!=='darwin'){expect(r.status).toBe(404);continue}
      expect(r.status).toBe(200)
      expect(r.headers.get('Content-Type')).toBe('application/octet-stream')
      expect(r.headers.get('Content-Disposition')).toMatch(/^attachment;/)
      expect(r.headers.get('X-Photo-Preview')).toBe('png')
      expect(r.headers.get('Cache-Control')).toContain('no-store')
      const image=Buffer.from(await r.arrayBuffer())
      expect(image.subarray(0,8)).toEqual(png.subarray(0,8))
      expect([image.readUInt32BE(16),image.readUInt32BE(20)]).toEqual([...size])
    }
    expect(Buffer.from(await (await fetch(url,{headers})).arrayBuffer())).toEqual(bytes)
  }finally{server.stop(true);rmSync(root,{recursive:true,force:true})}
})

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
      await get(2,tokensIn[0],'?thumb=1'),await get(1,undefined,'?thumb=1'),await get(3,undefined,'?thumb=1'),
      await get(0,tokensIn[0],'?preview=1','echo',13)])expect(r.status).toBe(404)
    const sent=await get(0,tokens(out)[0],'?preview=1','echo',13)
    expect(sent.status).toBe(process.platform==='darwin'?200:404)
    if(sent.ok)expect(sent.headers.get('X-Photo-Preview')).toBe('png')
    const pending=get(0)
    expect((await get(2,undefined,'?thumb=1')).status).toBe(429)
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
    const tile=get(2,undefined,'?thumb=1')
    expect((await get(0)).status).toBe(429)
    expect((await tile).status).toBe(process.platform==='darwin'?200:404)
    expect(Buffer.from(await (await get(0,undefined,'')).arrayBuffer())).toEqual(png)
    writeFileSync(path,Buffer.concat([png,Buffer.from('changed')]))
    expect((await get()).status).toBe(404)
    expect((await get(0,undefined,'?thumb=1')).status).toBe(404)
    renameSync(path,path+'.orig')
    symlinkSync(path+'.orig',path)
    expect((await get()).status).toBe(404)
  }finally{rmSync(root,{recursive:true,force:true})}
})
